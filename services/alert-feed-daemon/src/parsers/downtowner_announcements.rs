//! Twin of the Core Downtowner announcement normalizer.
use super::strip_html::is_js_space;
use serde_json::{Value, json};
use std::io;

fn invalid() -> io::Error {
    io::Error::other("Unreadable Downtowner announcement")
}

/// Optional text: missing or null is empty, any other type makes the row unreadable.
fn text<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    match row.get(key) {
        None | Some(Value::Null) => Some(""),
        Some(value) => Some(value.as_str()?.trim_matches(is_js_space)),
    }
}

fn read(row: &Value) -> Option<Value> {
    let id = row.get("id")?.as_i64()?;
    let (title, message) = (text(row, "title")?, text(row, "message")?);
    if title.is_empty() && message.is_empty() {
        return None;
    }
    let mut alert = json!({
        "id": id.to_string(),
        "title": if title.is_empty() { message } else { title },
        "effect": "UNKNOWN_EFFECT",
        "stopScoped": false,
    });
    if !title.is_empty() && !message.is_empty() {
        alert["description"] = json!(message);
    }
    Some(alert)
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let rows = payload.as_array().ok_or_else(invalid)?;
    let alerts: Vec<Value> = rows.iter().filter_map(read).collect();
    let is_partial = alerts.len() < rows.len();
    if is_partial && alerts.is_empty() {
        return Err(invalid());
    }
    Ok(json!({"alerts": alerts, "partial": is_partial}))
}
