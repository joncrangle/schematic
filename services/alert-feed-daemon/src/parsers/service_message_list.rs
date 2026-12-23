//! Twin of the Core service message list normalizer.
use super::strip_html::is_js_space;
use chrono::DateTime;
use serde_json::{Value, json};
use std::io;

fn invalid() -> io::Error {
    io::Error::other("Unreadable service message list")
}

/// The trimmed text of an optional field, or `None` when the field has another type.
fn text<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    match row.get(key) {
        None | Some(Value::Null) => Some(""),
        Some(Value::String(value)) => Some(value.trim_matches(is_js_space)),
        Some(_) => None,
    }
}

/// `YYYY-MM-DDTHH:MM:SS`, an optional fraction of up to nine digits, then `Z`.
fn is_created(value: &str) -> bool {
    let bytes = value.as_bytes();
    let shape = b"0000-00-00T00:00:00";
    let Some((head, tail)) = bytes.split_at_checked(shape.len()) else {
        return false;
    };
    let digits = |part: &[u8]| part.iter().all(u8::is_ascii_digit);
    let is_tail = match tail {
        b"Z" => true,
        [b'.', fraction @ .., b'Z'] => (1..=9).contains(&fraction.len()) && digits(fraction),
        _ => false,
    };
    is_tail
        && head.iter().zip(shape).all(|(byte, expected)| {
            if *expected == b'0' {
                byte.is_ascii_digit()
            } else {
                byte == expected
            }
        })
        && DateTime::parse_from_rfc3339(value).is_ok()
}

/// `Some(None)` is a withdrawn message; `None` is a row that can't be read.
fn read(row: &Value) -> Option<Option<Value>> {
    let created = row.get("created")?.as_str()?;
    let active = row.get("active")?.as_bool()?;
    let service_heading = text(row, "alert_heading")?;
    let service = text(row, "alert_body")?;
    let access_heading = text(row, "ada_heading")?;
    let access = text(row, "ada_message")?;
    if !active {
        return Some(None);
    }
    let is_access = service.is_empty();
    let full = if is_access { access } else { service };
    if full.is_empty() || !is_created(created) {
        return None;
    }
    let message = full
        .strip_prefix("General Message:")
        .map_or(full, |rest| rest.trim_start_matches(is_js_space));
    let heading = if is_access {
        access_heading
    } else {
        service_heading
    };
    // Without a heading of its own, a message may open with a caption in capitals.
    let captioned = message.split_once(": ").filter(|(caption, _)| {
        !caption.is_empty() && !caption.bytes().any(|byte| byte.is_ascii_lowercase())
    });
    let (title, body) = match captioned {
        _ if !heading.is_empty() => (heading, message),
        Some((caption, rest)) => (caption, rest.trim_matches(is_js_space)),
        None => (message, ""),
    };
    // Trains and stations are named only in prose.
    let mut alert = json!({
        "id": created,
        "title": title,
        "posted_at": created,
        "category": if is_access { "accessibility" } else { "service" },
        "effect": "UNKNOWN_EFFECT",
        "stopScoped": false,
    });
    if !body.is_empty() {
        alert["description"] = json!(body);
    }
    Some(Some(alert))
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let rows = payload.as_array().ok_or_else(invalid)?;
    let read: Vec<_> = rows.iter().map(read).collect();
    let unread = read.iter().filter(|row| row.is_none()).count();
    if unread > 0 && unread == rows.len() {
        return Err(invalid());
    }
    let alerts: Vec<Value> = read.into_iter().flatten().flatten().collect();
    Ok(json!({"alerts": alerts, "partial": unread > 0}))
}
