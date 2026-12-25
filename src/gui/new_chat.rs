use super::{Gui, theme::Palette};
use crate::{api::Api, app::Mode, model::Conversation};
use eframe::egui::{self, RichText};
use serde::Deserialize;
use serde_json::{Value, json};

const SEARCH_DELAY: f64 = 0.2;
// Slack searches its whole workspace over the network, so wait for a pause.
const REMOTE_SEARCH_DELAY: f64 = 0.6;

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub network: String,
    pub account_key: String,
    pub name: String,
    pub connected: bool,
    pub max_people: usize,
    pub can_name: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Person {
    pub id: String,
    pub name: String,
    pub detail: String,
    #[serde(rename = "contactID")]
    pub contact_id: Option<String>,
}

pub enum Event {
    Accounts(Result<Value, String>),
    People(u64, bool, Result<Value, String>),
    Created(u64, Result<Value, String>),
}

#[derive(Default)]
pub struct NewChat {
    session: u64,
    accounts: Option<Vec<Account>>,
    account: Option<Account>,
    query: String,
    people: Vec<Person>,
    selected: Vec<Person>,
    name: String,
    search_seq: u64,
    search_due: Option<f64>,
    remote_due: Option<f64>,
    searching: bool,
    searching_remote: bool,
    creating: bool,
    focus_search: bool,
    error: String,
    warning: String,
}

impl NewChat {
    fn choose(&mut self, account: Account, now: f64) {
        if self.account.as_ref() == Some(&account) {
            return;
        }
        // People on one network cannot be added on another.
        self.selected.clear();
        self.people.clear();
        self.error.clear();
        self.query.clear();
        self.account = Some(account);
        self.queue_search(now, 0.);
        self.focus_search = true;
    }
    fn queue_search(&mut self, now: f64, delay: f64) {
        self.search_seq += 1;
        self.search_due = Some(now + delay);
        self.searching = true;
        let remote =
            self.account.as_ref().is_some_and(|a| a.network == "slack") && !self.query.is_empty();
        self.remote_due = remote.then_some(now + REMOTE_SEARCH_DELAY);
        self.searching_remote = remote;
    }
    fn full(&self) -> bool {
        self.account
            .as_ref()
            .is_some_and(|a| self.selected.len() >= a.max_people)
    }
    fn toggle(&mut self, person: &Person) {
        if let Some(index) = self.selected.iter().position(|p| p.id == person.id) {
            self.selected.remove(index);
        } else if !self.full() {
            self.selected.push(person.clone());
        }
        self.error.clear();
    }
    fn body(&self) -> Option<Value> {
        let account = self.account.as_ref()?;
        if self.selected.is_empty() || self.creating {
            return None;
        }
        let people: Vec<&str> = self.selected.iter().map(|p| p.id.as_str()).collect();
        let named = account.can_name && people.len() > 1;
        Some(json!({
            "account": account.id,
            "people": people,
            "name": if named { self.name.trim() } else { "" },
        }))
    }
}

impl Gui {
    pub(super) fn open_new_chat(&mut self, ctx: &egui::Context) {
        if self.new_chat.is_some() {
            return;
        }
        self.app.mode = Mode::Browse;
        self.new_chat_session += 1;
        let mut dialog = NewChat {
            session: self.new_chat_session,
            ..Default::default()
        };
        if self.app.demo {
            dialog.accounts = Some(vec![]);
            dialog.error = "Creating chats is disabled in the design preview.".into();
        }
        self.new_chat = Some(dialog);
        self.request_new_chat(ctx, "/api/new-chat/accounts".into(), None, Event::Accounts);
    }

    fn request_new_chat(
        &self,
        ctx: &egui::Context,
        route: String,
        body: Option<Value>,
        event: impl FnOnce(Result<Value, String>) -> Event + Send + 'static,
    ) {
        let Some(api) = self.app.api.clone().filter(|_| !self.app.demo) else {
            return;
        };
        let (tx, ctx) = (self.media.tx.clone(), ctx.clone());
        tokio::spawn(async move {
            let result = send(&api, &route, body).await;
            let _ = tx.send(super::Event::NewChat(event(result)));
            ctx.request_repaint();
        });
    }

    pub(super) fn new_chat_event(&mut self, event: Event, now: f64) {
        if let Event::Created(session, result) = event {
            self.new_chat_created(session, result);
            return;
        }
        let Some(dialog) = &mut self.new_chat else {
            return;
        };
        match event {
            Event::Accounts(Ok(value)) => {
                let accounts: Vec<Account> =
                    serde_json::from_value(value["items"].clone()).unwrap_or_default();
                if dialog.account.is_none() {
                    // Prefer the account already on screen.
                    let current = self.app.active.as_ref();
                    let usable = || accounts.iter().filter(|a| a.connected);
                    let first = usable()
                        .find(|a| current.is_some_and(|c| c.account_key == a.account_key))
                        .or_else(|| {
                            usable().find(|a| current.is_some_and(|c| c.source == a.network))
                        })
                        .or_else(|| usable().next())
                        .cloned();
                    if let Some(account) = first {
                        dialog.choose(account, now);
                    }
                }
                dialog.accounts = Some(accounts);
            }
            Event::Accounts(Err(error)) => {
                dialog.accounts = Some(vec![]);
                dialog.error = error;
            }
            Event::People(seq, remote, result) if seq == dialog.search_seq => {
                if remote {
                    dialog.searching_remote = false;
                } else {
                    dialog.searching = false;
                }
                match result {
                    Ok(value) => {
                        let found: Vec<Person> =
                            serde_json::from_value(value["items"].clone()).unwrap_or_default();
                        if remote {
                            // Append so rows never move under the pointer.
                            for person in found {
                                if !dialog.people.iter().any(|p| p.id == person.id) {
                                    dialog.people.push(person);
                                }
                            }
                        } else {
                            dialog.people = found;
                        }
                    }
                    Err(error) => dialog.error = error,
                }
            }
            _ => {}
        }
    }

    fn new_chat_created(&mut self, session: u64, result: Result<Value, String>) {
        let current = self.new_chat.as_ref().is_some_and(|d| d.session == session);
        match result {
            Ok(value) => {
                let warning = value["warning"].as_str().unwrap_or("").to_owned();
                self.app.refresh(false);
                if !current {
                    self.app.notice = if warning.is_empty() {
                        "Chat created".into()
                    } else {
                        warning
                    };
                    return;
                }
                if warning.is_empty() {
                    self.new_chat = None;
                } else if let Some(dialog) = &mut self.new_chat {
                    dialog.creating = false;
                    dialog.warning = warning;
                }
                if let Ok(chat) =
                    serde_json::from_value::<Conversation>(value["conversation"].clone())
                {
                    self.choose_chat(chat);
                }
            }
            Err(error) => {
                if let Some(dialog) = self.new_chat.as_mut().filter(|_| current) {
                    dialog.creating = false;
                    dialog.error = error;
                } else {
                    self.app.notice = format!("Chat not created. {error}");
                }
            }
        }
    }

    fn run_new_chat_search(&mut self, ctx: &egui::Context, dialog: &mut NewChat) {
        let Some(account) = &dialog.account else {
            return;
        };
        let now = ctx.input(|i| i.time);
        let route = format!(
            "/api/new-chat/people?account={}&query={}",
            urlencoding::encode(&account.id),
            urlencoding::encode(dialog.query.trim())
        );
        let seq = dialog.search_seq;
        for (due, remote) in [
            (&mut dialog.search_due, false),
            (&mut dialog.remote_due, true),
        ] {
            match *due {
                Some(at) if at <= now => {
                    *due = None;
                    let suffix = if remote { "&remote=true" } else { "" };
                    self.request_new_chat(ctx, format!("{route}{suffix}"), None, move |r| {
                        Event::People(seq, remote, r)
                    });
                }
                Some(at) => ctx.request_repaint_after(std::time::Duration::from_secs_f64(at - now)),
                None => {}
            }
        }
    }

    pub(super) fn new_chat_window(&mut self, ctx: &egui::Context, p: Palette) {
        let Some(mut dialog) = self.new_chat.take() else {
            return;
        };
        self.run_new_chat_search(ctx, &mut dialog);
        let mut close = false;
        let modal = egui::Modal::new(egui::Id::new("new-chat")).show(ctx, |ui| {
            ui.set_width(420.);
            ui.horizontal(|ui| {
                ui.heading("New chat");
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    close |= ui.small_button("×").on_hover_text("Close").clicked();
                });
            });
            ui.add_space(6.);
            if !dialog.warning.is_empty() {
                ui.label("The chat was created.");
                ui.colored_label(p.accent, &dialog.warning);
                ui.add_space(10.);
                close |= ui.button("Done").clicked();
                return;
            }
            self.new_chat_accounts(ui, &mut dialog, p);
            if dialog.account.is_some() {
                self.new_chat_people(ui, &mut dialog, p);
            }
            if !dialog.error.is_empty() {
                ui.colored_label(p.accent, &dialog.error);
            }
            ui.add_space(8.);
            ui.horizontal(|ui| {
                let label = if dialog.selected.len() > 1 {
                    "Create group"
                } else {
                    "Open chat"
                };
                let body = dialog.body();
                let button = egui::Button::new(RichText::new(label).color(p.bg)).fill(p.accent);
                if ui.add_enabled(body.is_some(), button).clicked()
                    && let Some(body) = body
                {
                    dialog.creating = true;
                    dialog.error.clear();
                    let session = dialog.session;
                    self.request_new_chat(ctx, "/api/new-chat".into(), Some(body), move |r| {
                        Event::Created(session, r)
                    });
                }
                if dialog.creating {
                    ui.spinner();
                    ui.label("Creating…");
                }
            });
        });
        // A click outside must not discard a list of chosen people.
        let outside = modal.backdrop_response.clicked() && dialog.selected.is_empty();
        if !close && !outside {
            self.new_chat = Some(dialog);
        }
    }

    fn new_chat_accounts(&mut self, ui: &mut egui::Ui, dialog: &mut NewChat, p: Palette) {
        let Some(accounts) = dialog.accounts.clone() else {
            ui.spinner();
            return;
        };
        let now = ui.input(|i| i.time);
        ui.add_enabled_ui(!dialog.creating, |ui| {
            ui.horizontal_wrapped(|ui| {
                for account in &accounts {
                    let chosen = dialog.account.as_ref() == Some(account);
                    let response = ui
                        .add_enabled(
                            account.connected,
                            egui::Button::selectable(chosen, &account.name),
                        )
                        .on_disabled_hover_text("Not connected. Sign in under Accounts.");
                    if response.clicked() {
                        dialog.choose(account.clone(), now);
                    }
                }
            });
        });
        if !accounts.iter().any(|a| a.connected) && dialog.error.is_empty() {
            ui.label(
                RichText::new("Connect Discord, Slack, or WhatsApp under Accounts first.")
                    .color(p.muted),
            );
        }
        ui.add_space(6.);
    }

    fn new_chat_people(&mut self, ui: &mut egui::Ui, dialog: &mut NewChat, p: Palette) {
        let Some(account) = dialog.account.clone() else {
            return;
        };
        ui.add_enabled_ui(!dialog.creating, |ui| {
            if !dialog.selected.is_empty() {
                let mut removed = None;
                egui::ScrollArea::vertical()
                    .id_salt("new-chat-selected")
                    .max_height(84.)
                    .show(ui, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            for person in &dialog.selected {
                                let chip = egui::Button::new(format!("{}  ×", person.name));
                                if ui
                                    .add(chip.fill(p.select))
                                    .on_hover_text("Remove")
                                    .clicked()
                                {
                                    removed = Some(person.clone());
                                }
                            }
                        });
                    });
                if let Some(person) = removed {
                    dialog.toggle(&person);
                }
            }
            if account.can_name && dialog.selected.len() > 1 {
                ui.add(
                    egui::TextEdit::singleline(&mut dialog.name)
                        .hint_text("Group name (optional)")
                        .desired_width(f32::INFINITY),
                );
            }
            let hint = match account.network.as_str() {
                "whatsapp" => "Search names, or type a number like +1 412…",
                "discord" => "Search your Discord friends…",
                _ => "Search people in this workspace…",
            };
            let search = ui.add(
                egui::TextEdit::singleline(&mut dialog.query)
                    .hint_text(hint)
                    .desired_width(f32::INFINITY),
            );
            if std::mem::take(&mut dialog.focus_search) {
                search.request_focus();
            }
            if search.changed() {
                let now = ui.input(|i| i.time);
                dialog.queue_search(now, SEARCH_DELAY);
            }
            // Enter adds the top match once the list matches what was typed.
            if search.lost_focus()
                && ui.input(|i| i.key_pressed(egui::Key::Enter))
                && !dialog.searching
                && !dialog.query.trim().is_empty()
                && let Some(person) = dialog.people.first().cloned()
            {
                if !dialog.selected.iter().any(|s| s.id == person.id) {
                    dialog.toggle(&person);
                }
                dialog.query.clear();
                let now = ui.input(|i| i.time);
                dialog.queue_search(now, 0.);
                dialog.focus_search = true;
            }
            ui.add_space(4.);
            self.new_chat_list(ui, dialog, p);
            if dialog.full() {
                ui.label(
                    RichText::new(format!(
                        "{} allows up to {} other people.",
                        crate::model::source_label(&account.network),
                        account.max_people
                    ))
                    .small()
                    .color(p.muted),
                );
            }
        });
    }

    fn new_chat_list(&mut self, ui: &mut egui::Ui, dialog: &mut NewChat, p: Palette) {
        let people = dialog.people.clone();
        let busy = dialog.searching || dialog.searching_remote;
        let full = dialog.full();
        egui::ScrollArea::vertical()
            .id_salt("new-chat-people")
            .max_height(300.)
            .min_scrolled_height(300.)
            .auto_shrink([false, false])
            .show_rows(ui, 40., people.len().max(1), |ui, range| {
                if people.is_empty() {
                    let empty = if busy {
                        "Searching…"
                    } else {
                        "No people found"
                    };
                    ui.label(RichText::new(empty).color(p.muted));
                    return;
                }
                for person in &people[range] {
                    let chosen = dialog.selected.iter().any(|s| s.id == person.id);
                    let (rect, row) = ui.allocate_exact_size(
                        egui::vec2(ui.available_width(), 40.),
                        egui::Sense::click(),
                    );
                    row.widget_info(|| {
                        egui::WidgetInfo::selected(
                            egui::WidgetType::Checkbox,
                            chosen || !full,
                            chosen,
                            &person.name,
                        )
                    });
                    if chosen || row.hovered() {
                        ui.painter().rect_filled(rect, 6., p.select);
                    }
                    let mut inner = ui.new_child(
                        egui::UiBuilder::new()
                            .max_rect(rect.shrink2(egui::vec2(6., 4.)))
                            .layout(egui::Layout::left_to_right(egui::Align::Center)),
                    );
                    let picture = self.avatar(
                        &mut inner,
                        person.contact_id.as_deref(),
                        &person.name,
                        28.,
                        p,
                    );
                    let color = if full && !chosen { p.muted } else { p.text };
                    let mark = if chosen { "✔ " } else { "" };
                    let name = RichText::new(format!("{mark}{}", person.name)).color(color);
                    inner.add(egui::Label::new(name).truncate().selectable(false));
                    if person.detail != person.name {
                        let detail = RichText::new(&person.detail).small().color(p.muted);
                        inner.add(egui::Label::new(detail).truncate().selectable(false));
                    }
                    if row.clicked() || picture.clicked() {
                        dialog.toggle(person);
                    }
                }
            });
        if dialog.searching_remote && !people.is_empty() {
            ui.label(
                RichText::new("Searching the rest of the workspace…")
                    .small()
                    .color(p.muted),
            );
        }
    }
}

async fn send(api: &Api, route: &str, body: Option<Value>) -> Result<Value, String> {
    match body {
        Some(body) => api.post(route, body).await,
        None => api.get(route).await,
    }
    .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;

    fn person(n: usize) -> Person {
        Person {
            id: format!("p{n}"),
            name: format!("Person {n}"),
            ..Default::default()
        }
    }
    fn accounts() -> Value {
        json!({"items":[
            {"id":"whatsapp:1","network":"whatsapp","accountKey":"whatsapp","name":"WhatsApp","connected":false,"maxPeople":1023,"canName":true},
            {"id":"slack:T1-U1","network":"slack","accountKey":"slack:T1","name":"Lab","connected":true,"maxPeople":2,"canName":false},
            {"id":"discord","network":"discord","accountKey":"discord","name":"Discord","connected":true,"maxPeople":9,"canName":true},
        ]})
    }
    fn gui(ctx: &egui::Context) -> Gui {
        let mut gui = Gui::new(App::new(None, true), ctx);
        gui.open_new_chat(ctx);
        gui
    }

    #[test]
    fn dialog_prefers_the_open_account_and_clears_people_when_switching() {
        let ctx = egui::Context::default();
        let mut gui = gui(&ctx);
        gui.app.active.as_mut().unwrap().source = "discord".into();
        gui.new_chat_event(Event::Accounts(Ok(accounts())), 0.);
        let dialog = gui.new_chat.as_mut().unwrap();
        assert_eq!(dialog.account.as_ref().unwrap().id, "discord");
        dialog.toggle(&person(1));
        dialog.toggle(&person(2));
        dialog.name = " Rides ".into();
        assert_eq!(
            dialog.body().unwrap(),
            json!({"account":"discord","people":["p1","p2"],"name":"Rides"})
        );
        let slack = dialog.accounts.as_ref().unwrap()[1].clone();
        dialog.choose(slack, 1.);
        assert!(dialog.selected.is_empty() && dialog.body().is_none());
        for n in 1..=3 {
            dialog.toggle(&person(n));
        }
        assert_eq!(dialog.selected.len(), 2, "Slack's limit is respected");
        assert_eq!(dialog.body().unwrap()["name"], "");
        dialog.creating = true;
        assert!(dialog.body().is_none(), "a second click cannot submit");
    }

    #[test]
    fn stale_people_are_ignored_and_remote_results_append() {
        let ctx = egui::Context::default();
        let mut gui = gui(&ctx);
        gui.new_chat_event(Event::Accounts(Ok(accounts())), 0.);
        let seq = gui.new_chat.as_ref().unwrap().search_seq;
        let people = |ids: &[&str]| {
            let items: Vec<Value> = ids.iter().map(|id| json!({"id":id,"name":id})).collect();
            Ok(json!({"items":items}))
        };
        gui.new_chat_event(Event::People(seq - 1, false, people(&["old"])), 0.);
        assert!(gui.new_chat.as_ref().unwrap().people.is_empty());
        gui.new_chat_event(Event::People(seq, false, people(&["a", "b"])), 0.);
        gui.new_chat_event(Event::People(seq, true, people(&["b", "c"])), 0.);
        let ids: Vec<_> = gui.new_chat.as_ref().unwrap().people.iter().collect();
        assert_eq!(
            ids.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
    }

    #[test]
    fn created_chat_opens_and_errors_keep_the_selection() {
        let ctx = egui::Context::default();
        let mut gui = gui(&ctx);
        gui.new_chat_event(Event::Accounts(Ok(accounts())), 0.);
        let dialog = gui.new_chat.as_mut().unwrap();
        dialog.toggle(&person(1));
        dialog.creating = true;
        let session = dialog.session;
        gui.new_chat_event(Event::Created(session, Err("Refused".into())), 0.);
        let dialog = gui.new_chat.as_ref().unwrap();
        assert_eq!(
            (dialog.error.as_str(), dialog.selected.len()),
            ("Refused", 1)
        );
        let chat = json!({"conversation":{"id":"matrix:!new:chord.local","title":"New","source":"slack","kind":"chat"},"warning":""});
        gui.new_chat_event(Event::Created(session, Ok(chat)), 0.);
        assert!(gui.new_chat.is_none());
        assert_eq!(
            gui.app.active.as_ref().unwrap().id,
            "matrix:!new:chord.local"
        );
    }

    #[test]
    fn dialog_lists_people_at_normal_and_compact_sizes() {
        for size in [[1240., 820.], [800., 600.]] {
            let ctx = egui::Context::default();
            let mut gui = gui(&ctx);
            gui.new_chat_event(Event::Accounts(Ok(accounts())), 0.);
            let dialog = gui.new_chat.as_mut().unwrap();
            dialog.error.clear();
            dialog.people = (1..=30).map(person).collect();
            dialog.selected = vec![person(1), person(2)];
            let mut output = None;
            for _ in 0..3 {
                output = Some(ctx.run(
                    egui::RawInput {
                        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, size.into())),
                        ..Default::default()
                    },
                    |ctx| {
                        let p = gui.theme.palette(ctx.theme());
                        gui.new_chat_window(ctx, p);
                    },
                ));
            }
            let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, size.into());
            let texts: Vec<_> = output
                .unwrap()
                .shapes
                .into_iter()
                .filter_map(|s| match s.shape {
                    egui::Shape::Text(t) => Some((t.galley.job.text.clone(), t.pos)),
                    _ => None,
                })
                .collect();
            for label in ["Lab", "Person 3", "Create group"] {
                let (_, pos) = texts
                    .iter()
                    .find(|(text, _)| text == label)
                    .unwrap_or_else(|| panic!("missing {label}"));
                assert!(screen.contains(*pos), "{label} at {pos:?}");
            }
        }
    }
}
