use crate::{
    api::Api,
    images::{self, Decoded, Target},
};
use eframe::egui::{self, TextureHandle};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

// Large phone photos can require hundreds of MB before resizing.
static IMAGE_DECODES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

const MAX_IMAGES: usize = 96;
const MAX_IMAGE_BYTES: usize = 48 * 1024 * 1024;
const MAX_AVATARS: usize = 2048;
const MAX_EMOJI: usize = 512;

fn media_group(key: &str) -> usize {
    if key.starts_with("avatar:") {
        1
    } else if key.starts_with("emoji:") {
        2
    } else {
        0
    }
}

#[derive(Clone)]
pub enum Request {
    Image(Target),
    Avatar(String),
    SelfAvatar(String),
    Emoji(String),
    DiscordEmoji(String),
    SlackEmoji { room: String, name: String },
}
impl Request {
    pub fn key(&self) -> String {
        match self {
            Self::Image(t) => t.key(),
            Self::Avatar(id) => format!("avatar:{id}"),
            Self::SelfAvatar(conversation) => format!("avatar:self:{conversation}"),
            Self::Emoji(mxc) => format!("emoji:{mxc}"),
            Self::DiscordEmoji(id) => format!("emoji:discord:{id}"),
            Self::SlackEmoji { room, name } => format!("emoji:slack:{room}:{name}"),
        }
    }
}
pub enum Entry {
    Loading,
    Ready {
        texture: TextureHandle,
        data: Decoded,
        used: Instant,
    },
    Failed(String),
}
pub enum Event {
    Media(String, Box<Result<Decoded, String>>),
    File(std::path::PathBuf),
    Notice(String),
    Search(u64, Result<serde_json::Value, String>),
    ComposerRoom(String, Vec<MentionMember>, Vec<RoomEmoji>),
    DiscordEmojis(String, Result<DiscordCatalog, String>),
    DiscordReaction(String, String, Result<String, String>),
    NewChat(super::new_chat::Event),
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionMember {
    pub id: String,
    pub full_name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub is_self: bool,
}

#[derive(serde::Deserialize)]
pub struct RoomEmoji {
    pub name: String,
    pub mxc: Option<String>,
    #[serde(default)]
    pub thumbnail: bool,
}

#[derive(serde::Deserialize)]
pub struct DiscordCatalog {
    pub items: Vec<DiscordEmoji>,
    #[serde(default)]
    pub roles: Vec<String>,
}

#[derive(Clone, serde::Deserialize)]
pub struct DiscordEmoji {
    pub id: String,
    pub name: String,
    pub mxc: Option<String>,
}
pub struct Media {
    pub cache: HashMap<String, Entry>,
    pub tx: UnboundedSender<Event>,
    rx: UnboundedReceiver<Event>,
    retries: HashMap<String, (u8, Instant)>,
    pending: usize,
    pending_avatars: usize,
}
impl Default for Media {
    fn default() -> Self {
        let (tx, rx) = unbounded_channel();
        Self {
            cache: HashMap::new(),
            tx,
            rx,
            retries: HashMap::new(),
            pending: 0,
            pending_avatars: 0,
        }
    }
}
impl Media {
    pub fn request(&mut self, request: Request, api: Option<Api>, ctx: &egui::Context) {
        let key = request.key();
        let avatar = matches!(&request, Request::Avatar(_) | Request::SelfAvatar(_));
        let mut retry = false;
        if matches!(self.cache.get(&key), Some(Entry::Failed(_)))
            && let Some(&(attempts, after)) = self.retries.get(&key)
            && attempts < 3
        {
            if let Some(delay) = after.checked_duration_since(Instant::now()) {
                ctx.request_repaint_after(delay);
            } else {
                retry = true;
            }
        }
        if (self.cache.contains_key(&key) && !retry)
            || self.pending >= 16
            || (avatar && self.pending_avatars >= 2)
        {
            return;
        }
        let Some(api) = api else { return };
        if !self.cache.contains_key(&key) {
            self.retries.remove(&key);
        }
        self.cache.insert(key.clone(), Entry::Loading);
        self.pending += 1;
        if avatar {
            self.pending_avatars += 1;
        }
        let emoji = matches!(
            &request,
            Request::Emoji(_) | Request::DiscordEmoji(_) | Request::SlackEmoji { .. }
        );
        let tx = self.tx.clone();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let result=async{
    let value=match request {
     Request::Image(t)=>api.post(&Api::conversation(&t.chat,"attachment"),serde_json::json!({"messageID":t.message,"index":t.index,"attachmentID":t.attachment["id"]})).await?,
     Request::Avatar(id)=>api.get(&format!("/api/contacts/{}/avatar",urlencoding::encode(&id))).await?,
     Request::SelfAvatar(conversation)=>api.get(&Api::conversation(&conversation,"self-avatar")).await?,
     Request::Emoji(mxc)=>api.get(&format!("/api/matrix/emoji?mxc={}",urlencoding::encode(&mxc))).await?,
     Request::DiscordEmoji(id)=>api.get(&format!("/api/discord/emoji-image?id={}",urlencoding::encode(&id))).await?,
     Request::SlackEmoji { room, name }=>api.get(&format!("/api/slack/emoji-image?roomID={}&name={}",urlencoding::encode(&room),urlencoding::encode(&name))).await?,
    };
    let encoded=value["data"].as_str().ok_or_else(||anyhow::anyhow!("No image data"))?.to_owned();
    let permit = IMAGE_DECODES.acquire().await?;
    tokio::task::spawn_blocking(move||{
        let _permit = permit;
        let mut decoded=images::decode(&encoded)?;
        let size=if emoji {96} else if avatar {128} else {1440};
        decoded.image=decoded.image.thumbnail(size,size);
        Ok::<_,anyhow::Error>(decoded)
    }).await?
   }.await.map_err(|e:anyhow::Error|format!("{e:#}"));
            let _ = tx.send(Event::Media(key, Box::new(result)));
            ctx.request_repaint();
        });
    }
    pub fn poll(&mut self, ctx: &egui::Context) -> Vec<Event> {
        let mut others = vec![];
        // Keep texture uploads bounded so pointer and compositor events get time.
        for _ in 0..2 {
            let Ok(event) = self.rx.try_recv() else {
                break;
            };
            match event {
                Event::Media(key, result) => {
                    self.pending = self.pending.saturating_sub(1);
                    if key.starts_with("avatar:") {
                        self.pending_avatars = self.pending_avatars.saturating_sub(1);
                    }
                    match *result {
                        Ok(mut data) => {
                            self.retries.remove(&key);
                            let rgba = data.image.to_rgba8();
                            let texture = ctx.load_texture(
                                &key,
                                egui::ColorImage::from_rgba_unmultiplied(
                                    [rgba.width() as usize, rgba.height() as usize],
                                    rgba.as_raw(),
                                ),
                                egui::TextureOptions::LINEAR,
                            );
                            data.image = image::DynamicImage::new_rgba8(0, 0);
                            // Avatars are only ever drawn from their texture, so keeping the
                            // original encoded bytes just wastes the shared byte budget.
                            if media_group(&key) != 0 {
                                data.bytes = Vec::new();
                            }
                            self.cache.insert(
                                key,
                                Entry::Ready {
                                    texture,
                                    data,
                                    used: Instant::now(),
                                },
                            );
                        }
                        Err(error) => {
                            let attempts =
                                self.retries.get(&key).map_or(0, |(attempts, _)| *attempts) + 1;
                            self.retries.insert(
                                key.clone(),
                                (
                                    attempts,
                                    Instant::now()
                                        + Duration::from_secs(2_u64.pow(u32::from(attempts))),
                                ),
                            );
                            self.cache.insert(key, Entry::Failed(error));
                        }
                    }
                }
                event => others.push(event),
            }
        }
        if !self.rx.is_empty() {
            ctx.request_repaint();
        }
        self.evict();
        others
    }
    // Bound original-file and texture storage, retaining the most recently shown media.
    // Only Ready entries count toward the limits: Loading and Failed placeholders cannot be
    // evicted, so counting them made every Ready texture (including all sidebar avatars)
    // get dropped and reloaded each frame once enough placeholders had piled up.
    // Avatars are small and redrawn constantly, so they get their own, larger budget and
    // do not compete with full-size images.
    fn evict(&mut self) {
        loop {
            let mut bytes = 0;
            let mut counts = [0; 3];
            for (key, entry) in &self.cache {
                if let Entry::Ready { data, .. } = entry {
                    counts[media_group(key)] += 1;
                    bytes += data.bytes.len();
                }
            }
            let over_limit = [
                counts[0] > MAX_IMAGES || bytes > MAX_IMAGE_BYTES,
                counts[1] > MAX_AVATARS,
                counts[2] > MAX_EMOJI,
            ];
            let Some(group) = over_limit.iter().position(|over| *over) else {
                return;
            };
            let oldest = self
                .cache
                .iter()
                .filter_map(|(k, v)| match v {
                    Entry::Ready { used, .. } if media_group(k) == group => {
                        Some((k.clone(), *used))
                    }
                    _ => None,
                })
                .min_by_key(|(_, used)| *used);
            let Some((key, _)) = oldest else { return };
            self.cache.remove(&key);
        }
    }
    pub fn texture(&mut self, key: &str) -> Option<TextureHandle> {
        match self.cache.get_mut(key) {
            Some(Entry::Ready { texture, used, .. }) => {
                *used = Instant::now();
                Some(texture.clone())
            }
            _ => None,
        }
    }
    pub fn download_file(&self, target: Target, api: Option<Api>, ctx: &egui::Context) {
        let Some(api) = api else {
            return;
        };
        let tx = self.tx.clone();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            use base64::Engine;
            let result = async {
                let value = api.post(&Api::conversation(&target.chat, "attachment"), serde_json::json!({"messageID":target.message,"index":target.index,"attachmentID":target.attachment["id"]})).await?;
                let encoded = value["data"].as_str().ok_or_else(|| anyhow::anyhow!("Attachment has no file data"))?;
                if encoded.len() > images::MAX_BYTES * 4 / 3 + 8 { anyhow::bail!("Attachment exceeds 20 MB"); }
                let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded).or_else(|_| base64::engine::general_purpose::STANDARD.decode(encoded))?;
                if bytes.len() > images::MAX_BYTES { anyhow::bail!("Attachment exceeds 20 MB"); }
                let name = value["fileName"].as_str().unwrap_or_else(|| target.name());
                save_dialog(&bytes, name).await
            }.await;
            let notice = match result {
                Ok(Some(file)) => format!("Saved {}", file.display()),
                Ok(None) => "Download cancelled".into(),
                Err(e) => format!("Download failed: {e:#}"),
            };
            let _ = tx.send(Event::Notice(notice));
            ctx.request_repaint();
        });
    }
    pub fn save_original(&self, target: &Target, ctx: &egui::Context) {
        let Some(Entry::Ready { data, .. }) = self.cache.get(&target.key()) else {
            return;
        };
        let bytes = data.bytes.clone();
        let name = if std::path::Path::new(target.name()).extension().is_none() {
            format!("{}.{}", target.name(), data.extension)
        } else {
            target.name().to_owned()
        };
        let tx = self.tx.clone();
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let notice = match save_dialog(&bytes, &name).await {
                Ok(Some(file)) => format!("Saved {}", file.display()),
                Ok(None) => "Download cancelled".into(),
                Err(error) => format!("Save failed: {error:#}"),
            };
            let _ = tx.send(Event::Notice(notice));
            ctx.request_repaint();
        });
    }
    pub fn save(&self, target: &Target, brave: bool) -> Result<std::path::PathBuf, String> {
        let Some(Entry::Ready { data, .. }) = self.cache.get(&target.key()) else {
            return Err("Image is still loading".into());
        };
        let file = images::save(data, target.name()).map_err(|e| e.to_string())?;
        if brave {
            crate::gui::links::open(&file).map_err(|e| e.to_string())?;
        }
        Ok(file)
    }
}

// rfd's xdg-portal backend delegates to the desktop's configured FileChooser.
async fn save_dialog(bytes: &[u8], name: &str) -> anyhow::Result<Option<std::path::PathBuf>> {
    let name = std::path::Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment");
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Save attachment")
        .set_file_name(name)
        .save_file()
        .await
    else {
        return Ok(None);
    };
    file.write(bytes).await?;
    Ok(Some(file.path().to_owned()))
}
