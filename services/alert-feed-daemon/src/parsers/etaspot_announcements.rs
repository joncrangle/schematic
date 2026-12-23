//! Twin of the Core ETA SPOT announcement normalizer.
use super::strip_html::is_js_space;
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::io;

const WALL_TIME: &str = "%Y-%m-%d %H:%M:%S";

fn invalid() -> io::Error {
    io::Error::other("Unreadable ETA SPOT announcement")
}

/// Local `YYYY-MM-DD HH:MM:SS`, as the wall time the shared decoder resolves.
fn wall_time(value: &str) -> Option<String> {
    let time = NaiveDateTime::parse_from_str(value, WALL_TIME).ok()?;
    // Formatting back rejects unpadded fields and a leap second.
    (value.len() == 19 && !value.ends_with(":60") && time.format(WALL_TIME).to_string() == value)
        .then(|| time.format("%Y-%m-%dT%H:%M:%S.000Z").to_string())
}

fn read(row: &Value) -> Option<Value> {
    let field = |key: &str| row.get(key).and_then(Value::as_str);
    let lines: Vec<&str> = field("text")?
        .split('\n')
        .map(|line| line.trim_matches(is_js_space))
        .filter(|line| !line.is_empty())
        .collect();
    let (title, rest) = lines.split_first()?;
    let (start, end) = (wall_time(field("start")?)?, wall_time(field("end")?)?);
    if end <= start {
        return None;
    }
    // The operator's own effect covers the whole period, though the text may name one day.
    // Routes and stops are named only in prose.
    let mut alert = json!({
        "title": title,
        "effect": "UNKNOWN_EFFECT",
        "stopScoped": false,
        "activePeriod": {"start": start, "end": end},
    });
    if !rest.is_empty() {
        alert["description"] = json!(rest.join("\n"));
    }
    Some(alert)
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let groups = payload
        .get("get_service_announcements")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let rows: Vec<&Value> = groups
        .iter()
        .flat_map(|group| match group.get("announcements") {
            Some(Value::Array(announcements)) => announcements.iter().collect(),
            _ => vec![group],
        })
        .collect();
    let alerts: Vec<Value> = rows.iter().filter_map(|row| read(row)).collect();
    let is_partial = alerts.len() < rows.len();
    if is_partial && alerts.is_empty() {
        return Err(invalid());
    }
    Ok(json!({"alerts": alerts, "partial": is_partial}))
}
