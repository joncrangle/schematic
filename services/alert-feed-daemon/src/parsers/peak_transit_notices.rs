use std::io;

use chrono::{DateTime, SecondsFormat};
use serde::Deserialize;
use serde_json::{Value, json};

use super::strip_html::is_js_space;

/// The rider page lists the notices posted in the last three months.
const LISTED_SECONDS: i64 = 92 * 86_400;

#[derive(Deserialize)]
struct Document {
    success: bool,
    fcm_notifications: Option<Vec<Value>>,
    details: Option<Vec<Banner>>,
}

#[derive(Deserialize)]
struct Banner {
    #[serde(rename = "bannerMessage")]
    message: Option<String>,
    #[serde(rename = "bannerStatus")]
    status: i64,
}

#[derive(Deserialize)]
struct Notice {
    id: Value,
    title: Option<String>,
    body: Option<String>,
    created: i64,
    display_start: Option<i64>,
    display_end: Option<i64>,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unreadable Peak Transit notices",
    )
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value
        .map(|text| text.trim_matches(is_js_space))
        .filter(|text| !text.is_empty())
}

fn stamp(seconds: i64) -> Option<String> {
    DateTime::from_timestamp(seconds, 0)
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn read(row: &Value) -> Option<Value> {
    let row = Notice::deserialize(row).ok()?;
    let id = match &row.id {
        Value::String(id) => id.clone(),
        Value::Number(id) => id.to_string(),
        _ => return None,
    };
    let body = trimmed(row.body.as_deref());
    let title = trimmed(row.title.as_deref()).or(body)?;
    let start = row.display_start.filter(|s| *s != 0).unwrap_or(row.created);
    let end = row
        .display_end
        .filter(|s| *s != 0)
        .unwrap_or(row.created + LISTED_SECONDS);
    Some(json!({
        "id": id,
        "title": title,
        "description": body.unwrap_or(title),
        "effect": "UNKNOWN_EFFECT",
        "activePeriod": {"start": stamp(start.min(end))?, "end": stamp(end)?},
    }))
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let document = Document::deserialize(payload).map_err(|_| invalid())?;
    if !document.success {
        return Err(invalid());
    }
    if let Some(details) = document.details {
        let alerts: Vec<_> = details
            .iter()
            .filter(|row| row.status == 1)
            .filter_map(|row| trimmed(row.message.as_deref()))
            .map(|message| {
                json!({"id":"banner","title":message,"description":message,"effect":"UNKNOWN_EFFECT"})
            })
            .collect();
        return Ok(json!({"alerts": alerts, "partial": false}));
    }
    let rows = document.fcm_notifications.ok_or_else(invalid)?;
    let alerts: Vec<_> = rows.iter().filter_map(read).collect();
    let unread = rows.len() - alerts.len();
    if unread > 0 && unread == rows.len() {
        return Err(invalid());
    }
    Ok(json!({"alerts": alerts, "partial": unread > 0}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/peak-transit-notices/contract.json"
        ))
        .unwrap();
        for case in contract.as_array().unwrap() {
            assert_eq!(normalize(&case["input"]).unwrap(), case["output"]);
        }
        assert!(normalize(&json!({"success": false})).is_err());
    }
}
