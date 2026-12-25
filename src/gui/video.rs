mod mpv;

use crate::{api::Api, images::Target};
use anyhow::{Context, Result, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use eframe::egui::{self, ColorImage, TextureHandle, TextureOptions};
use serde_json::Value;
use std::{
    io::Write,
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

pub fn is_video(attachment: &Value) -> bool {
    attachment["type"] == "video"
        || attachment["mimeType"]
            .as_str()
            .is_some_and(|mime| mime.starts_with("video/"))
}

enum Control {
    TogglePause,
    Seek(f64),
}

#[derive(Clone, Default, PartialEq)]
struct Playback {
    position: f64,
    duration: f64,
    paused: bool,
}

#[derive(Default)]
struct Output {
    frame: Option<ColorImage>,
    playback: Playback,
    error: Option<String>,
}

pub struct Player {
    name: String,
    controls: mpsc::Sender<Control>,
    output: Arc<Mutex<Output>>,
    download: tokio::task::JoinHandle<()>,
    texture: Option<TextureHandle>,
    seek: Option<f64>,
}

impl Player {
    pub fn open(target: Target, api: Option<Api>, ctx: &egui::Context) -> Self {
        let name = target.name().to_owned();
        let output = Arc::new(Mutex::new(Output::default()));
        let (controls, receiver) = mpsc::channel();
        let ctx = ctx.clone();
        let result = output.clone();
        let download = tokio::spawn(async move {
            let playback = async {
                let api = api.context("Chord API is unavailable")?;
                let data = api
                    .post(
                        &Api::conversation(&target.chat, "attachment"),
                        serde_json::json!({
                            "messageID": target.message,
                            "index": target.index,
                            "attachmentID": target.attachment["id"],
                        }),
                    )
                    .await?;
                tokio::task::spawn_blocking({
                    let ctx = ctx.clone();
                    let result = result.clone();
                    move || play(data, receiver, &result, &ctx)
                })
                .await?
            }
            .await;
            if let Err(error) = playback {
                result.lock().unwrap().error = Some(format!("{error:#}"));
                ctx.request_repaint();
            }
        });
        Self {
            name,
            controls,
            output,
            download,
            texture: None,
            seek: None,
        }
    }

    pub fn show(&mut self, ctx: &egui::Context) -> bool {
        let (frame, playback, error) = {
            let mut output = self.output.lock().unwrap();
            (
                output.frame.take(),
                output.playback.clone(),
                output.error.clone(),
            )
        };
        if let Some(frame) = frame {
            if let Some(texture) = self.texture.as_mut() {
                texture.set(frame, TextureOptions::LINEAR);
            } else {
                self.texture = Some(ctx.load_texture("video", frame, TextureOptions::LINEAR));
            }
        }

        let screen = ctx.content_rect();
        let max_width = (screen.width() - 48.).clamp(240., 840.);
        let max_height = (screen.height() - 125.).max(120.);
        let video_size = self.texture.as_ref().map(|texture| {
            let size = texture.size_vec2();
            size * (max_width / size.x).min(max_height / size.y)
        });
        let width = video_size
            .map_or(360., |size| size.x.max(330.))
            .min(max_width);
        let response = egui::Modal::new(egui::Id::new("video-player")).show(ctx, |ui| {
            ui.set_width(width);
            let mut close = false;
            ui.horizontal(|ui| {
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    close = ui.button("Close").clicked();
                    ui.add(egui::Label::new(&self.name).truncate());
                });
            });
            if let Some(error) = error {
                ui.label(error);
            } else if let Some((texture, size)) = self.texture.as_ref().zip(video_size) {
                ui.vertical_centered(|ui| {
                    ui.image((texture.id(), size));
                });
                ui.horizontal(|ui| {
                    if ui
                        .button(if playback.paused { "Play" } else { "Pause" })
                        .clicked()
                    {
                        let _ = self.controls.send(Control::TogglePause);
                    }
                    let mut position = self.seek.unwrap_or(playback.position);
                    ui.spacing_mut().slider_width = (ui.available_width() - 80.).max(80.);
                    let slider = ui
                        .add_enabled(
                            playback.duration > 0.,
                            egui::Slider::new(&mut position, 0.0..=playback.duration)
                                .show_value(false)
                                .trailing_fill(true),
                        )
                        .on_hover_text("Seek");
                    if slider.dragged() {
                        self.seek = Some(position);
                    } else if slider.drag_stopped() || slider.changed() {
                        self.seek = None;
                        let _ = self.controls.send(Control::Seek(position));
                    }
                    ui.label(format!(
                        "{} / {}",
                        clock(position),
                        clock(playback.duration)
                    ));
                });
            } else {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.label("Loading video…");
                });
            }
            close
        });
        response.inner || response.should_close()
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.download.abort();
    }
}

fn clock(seconds: f64) -> String {
    let seconds = seconds as u64;
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn play(
    data: Value,
    controls: mpsc::Receiver<Control>,
    output: &Mutex<Output>,
    ctx: &egui::Context,
) -> Result<()> {
    let encoded = data["data"]
        .as_str()
        .context("Attachment has no video data")?;
    let limit = crate::images::MAX_BYTES;
    ensure!(
        encoded.len() <= limit.div_ceil(3) * 4,
        "Attachment exceeds 20 MB"
    );
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .or_else(|_| STANDARD.decode(encoded))?;
    ensure!(bytes.len() <= limit, "Attachment exceeds 20 MB");
    let mut file = tempfile::NamedTempFile::new()?;
    file.write_all(&bytes)?;
    drop(bytes);
    drop(data);

    let mut player = mpv::Mpv::open(file.path())?;
    let mut next_status = Instant::now();
    let mut previous = Playback::default();
    loop {
        match controls.recv_timeout(Duration::from_millis(if previous.paused { 50 } else { 12 })) {
            Ok(Control::TogglePause) => player.toggle_pause()?,
            Ok(Control::Seek(position)) => player.seek(position)?,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        player.check_events()?;
        let frame = player.frame()?;
        let mut changed = frame.is_some();
        if Instant::now() >= next_status {
            let playback = player.playback();
            if previous != playback {
                output.lock().unwrap().playback = playback.clone();
                previous = playback;
                changed = true;
            }
            next_status = Instant::now() + Duration::from_millis(100);
        }
        if let Some(frame) = frame {
            output.lock().unwrap().frame = Some(frame);
        }
        if changed {
            ctx.request_repaint();
        }
    }
}
