use crate::{
    api::Api,
    model::{Conversation, Message},
};
use anyhow::{Context, Result, bail};
use eframe::egui;
use std::collections::{BTreeMap, BTreeSet};
use tokio::{sync::oneshot, task::JoinSet};

#[derive(Default)]
pub(super) struct Selection {
    pub chat: String,
    pub anchor: Option<String>,
    pub ids: BTreeSet<String>,
    pub shift_click: bool,
    pub row_clicked: Option<String>,
    pending: Option<oneshot::Receiver<Result<Transcript>>>,
}

impl Selection {
    pub fn clear(&mut self) {
        self.anchor = None;
        self.ids.clear();
        self.pending = None;
    }

    pub fn extend(&mut self, clicked: &str, visible: &[&str]) {
        let Some(last) = visible.iter().position(|&id| id == clicked) else {
            return;
        };
        let anchor = self.anchor.get_or_insert_with(|| clicked.to_owned());
        let first = visible
            .iter()
            .position(|id| id == anchor)
            .unwrap_or_else(|| {
                *anchor = clicked.to_owned();
                last
            });
        self.ids = visible[first.min(last)..=first.max(last)]
            .iter()
            .map(|id| (*id).to_owned())
            .collect();
        self.pending = None;
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }

    pub fn poll(&mut self, ctx: &egui::Context) -> Option<String> {
        let result = match self.pending.as_mut()?.try_recv() {
            Ok(result) => result,
            Err(oneshot::error::TryRecvError::Empty) => return None,
            Err(oneshot::error::TryRecvError::Closed) => {
                Err(anyhow::anyhow!("Thread request was interrupted"))
            }
        };
        self.pending = None;
        Some(match result {
            Ok(transcript) => transcript.copy(ctx),
            Err(error) => format!("Could not copy messages: {error}"),
        })
    }

    pub fn copy(
        &mut self,
        ctx: &egui::Context,
        chat: &Conversation,
        messages: &[Message],
        order: &[usize],
        api: Option<&Api>,
    ) -> Option<String> {
        let selected: Vec<_> = order
            .iter()
            .map(|&index| &messages[index])
            .filter(|message| self.ids.contains(&message.id))
            .cloned()
            .collect();
        if selected.is_empty() || self.busy() {
            return None;
        }
        let roots: BTreeSet<_> = messages
            .iter()
            .filter_map(|m| m.thread_root_id.as_deref())
            .collect();
        let thread_ids: Vec<_> = selected
            .iter()
            .filter(|m| {
                !m.is_local_outgoing()
                    && (m.reply_count > 0
                        || roots.contains(m.id.as_str())
                        || (chat.kind == "archive" && m.id.starts_with('$')))
            })
            .map(|m| m.id.clone())
            .collect();
        let Some(api) = api.filter(|_| {
            !thread_ids.is_empty()
                && (chat.id.starts_with("matrix:")
                    || chat.thread_root_id.is_some()
                    || chat.kind == "archive")
        }) else {
            return Some(transcript(&selected, messages.iter()).copy(ctx));
        };
        let api = api.fresh();
        let chat = chat.clone();
        let loaded = messages.to_vec();
        let (mut tx, rx) = oneshot::channel();
        self.pending = Some(rx);
        let ctx = ctx.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {}
                result = fetch_threads(&api, &chat, thread_ids) => {
                    let result = result.map(|replies| transcript(&selected, replies.iter().chain(&loaded)));
                    let _ = tx.send(result);
                    ctx.request_repaint();
                }
            }
        });
        Some("Loading thread replies to copy…".into())
    }
}

async fn fetch_threads(api: &Api, chat: &Conversation, roots: Vec<String>) -> Result<Vec<Message>> {
    let requests: Vec<_> = if chat.kind == "archive" {
        let base = Api::conversation(&chat.id, "messages");
        roots
            .chunks(24)
            .map(|roots| {
                let query = roots
                    .iter()
                    .map(|root| format!("threadRoot={}", urlencoding::encode(root)))
                    .collect::<Vec<_>>()
                    .join("&");
                (format!("{base}?{query}"), roots.iter().cloned().collect())
            })
            .collect()
    } else {
        roots
            .into_iter()
            .map(|root| {
                let id = Api::matrix_thread(&chat.remote_id, &root);
                let route = Api::conversation(&id, "messages");
                (format!("{route}?contentOnly=true"), BTreeSet::from([root]))
            })
            .collect()
    };
    let mut requests = requests.into_iter();
    let mut pending = JoinSet::new();
    let mut replies = Vec::new();
    loop {
        while pending.len() < 4 {
            let Some((route, roots)) = requests.next() else {
                break;
            };
            let api = api.clone();
            pending.spawn(async move { fetch_thread_pages(&api, &route, &roots).await });
        }
        let Some(result) = pending.join_next().await else {
            break;
        };
        replies.extend(result??);
    }
    Ok(replies)
}

async fn fetch_thread_pages(
    api: &Api,
    route: &str,
    roots: &BTreeSet<String>,
) -> Result<Vec<Message>> {
    let mut cursor: Option<String> = None;
    let mut cursors = BTreeSet::new();
    let mut replies = Vec::new();
    loop {
        let page = if let Some(cursor) = &cursor {
            api.get(&format!("{route}&cursor={}", urlencoding::encode(cursor)))
                .await?
        } else {
            api.get(route).await?
        };
        if let Some(error) = page["_cache"]["error"].as_str() {
            bail!("{error}");
        }
        let messages: Vec<Message> = serde_json::from_value(page["items"].clone())?;
        replies.extend(messages.into_iter().filter(|m| {
            m.thread_root_id
                .as_deref()
                .is_some_and(|root| root != m.id && roots.contains(root))
        }));
        if page["hasMore"].as_bool() != Some(true) {
            return Ok(replies);
        }
        let next = page["oldestCursor"]
            .as_str()
            .filter(|c| !c.is_empty())
            .context("Thread pagination returned no cursor")?;
        if !cursors.insert(next.to_owned()) {
            bail!("Thread pagination repeated a cursor");
        }
        cursor = Some(next.to_owned());
    }
}

struct Transcript {
    text: String,
    count: usize,
}

impl Transcript {
    fn copy(self, ctx: &egui::Context) -> String {
        ctx.copy_text(self.text);
        match self.count {
            1 => "Copied 1 message".into(),
            count => format!("Copied {count} messages"),
        }
    }
}

fn transcript<'a>(
    selected: &'a [Message],
    messages: impl Iterator<Item = &'a Message>,
) -> Transcript {
    let ids: BTreeSet<_> = selected.iter().map(|m| m.id.as_str()).collect();
    let mut seen = BTreeSet::new();
    let mut replies: BTreeMap<&str, Vec<&Message>> = BTreeMap::new();
    for m in selected.iter().chain(messages) {
        if seen.insert(m.id.as_str())
            && let Some(root) = m.thread_root_id.as_deref()
            && root != m.id
        {
            replies.entry(root).or_default().push(m);
        }
    }
    for group in replies.values_mut() {
        group.sort_by(|a, b| a.timestamp.cmp(&b.timestamp).then_with(|| a.id.cmp(&b.id)));
    }
    seen.clear();
    let mut output = Vec::new();
    let roots = selected.iter().filter(|m| {
        !m.thread_root_id
            .as_deref()
            .is_some_and(|root| root != m.id && ids.contains(root))
    });
    for m in roots.chain(selected) {
        let mut stack = vec![(m, 0)];
        while let Some((m, depth)) = stack.pop() {
            if !seen.insert(&m.id) {
                continue;
            }
            let text = message_text(m);
            if depth == 0 {
                output.push(text);
            } else {
                let indent = "  ".repeat(depth);
                output.push(
                    text.split('\n')
                        .map(|line| format!("{indent}{line}"))
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
            }
            if let Some(group) = replies.get(m.id.as_str()) {
                stack.extend(group.iter().rev().map(|reply| (*reply, depth + 1)));
            }
        }
    }
    Transcript {
        count: output.len(),
        text: output.join("\n\n"),
    }
}

fn message_text(m: &Message) -> String {
    let mut lines = Vec::new();
    if !m.sender_name.is_empty() {
        lines.push(format!("{}:", m.sender_name));
    }
    if !m.subject.is_empty() {
        lines.push(format!("Subject: {}", m.subject));
    }
    if !m.text.is_empty() {
        lines.push(m.text.clone());
    }
    lines.extend(m.attachments.iter().map(|a| {
        format!(
            "[Attachment: {}]",
            a["fileName"].as_str().unwrap_or("unnamed")
        )
    }));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shift_click_extends_and_shrinks_the_range_in_either_direction() {
        let mut selection = Selection::default();
        let ids = ["oldest", "one", "two", "three", "newest"];
        selection.extend("three", &ids);
        selection.extend("one", &ids);
        assert_eq!(
            selection.ids,
            ["one", "two", "three"].map(str::to_owned).into()
        );
        selection.extend("newest", &ids);
        assert_eq!(selection.ids, ["three", "newest"].map(str::to_owned).into());
        selection.clear();
        selection.extend("two", &ids);
        assert_eq!(selection.ids, ["two".to_owned()].into());
    }

    #[test]
    fn transcript_keeps_thread_order_and_deduplicates_replies_from_overlapping_pages() {
        let message = |id: &str, root: Option<&str>, timestamp: &str| Message {
            id: id.into(),
            text: id.into(),
            timestamp: timestamp.into(),
            thread_root_id: root.map(str::to_owned),
            ..Message::default()
        };
        let selected = [
            message("parent", None, "1"),
            message("new reply", Some("parent"), "4"),
            message("next parent", None, "2"),
        ];
        let loaded = [
            message("new reply", Some("parent"), "4"),
            message("old reply\nsecond line", Some("parent"), "3"),
            message("other reply", Some("unselected parent"), "4"),
        ];
        let copied = transcript(&selected, loaded.iter());
        assert_eq!(copied.count, 4);
        assert_eq!(
            copied.text,
            "parent\n\n  old reply\n  second line\n\n  new reply\n\nnext parent"
        );
        let reply = transcript(&selected[1..2], loaded.iter());
        assert_eq!(reply.count, 1);
        assert_eq!(reply.text, "new reply");
    }
}
