use std::io;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::strip_html::is_js_space;

/// The publisher's code for a board with nothing on it.
const NO_ALERTS: &str = "25";

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Row {
    alert_id: String,
    headline: String,
    short_description: Option<String>,
    full_description: Option<Body>,
    severity_score: String,
    impact: String,
    event_start: Option<String>,
    event_end: Option<String>,
    #[serde(rename = "TBD")]
    tbd: Option<String>,
    impacted_service: Impacted,
}

#[derive(Deserialize)]
struct Body {
    #[serde(rename = "#cdata-section")]
    text: Option<String>,
}

#[derive(Deserialize)]
struct Impacted {
    #[serde(rename = "Service")]
    service: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Service {
    service_type: String,
    service_id: String,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn trimmed(value: Option<&str>) -> Option<&str> {
    value
        .map(|text| text.trim_matches(is_js_space))
        .filter(|text| !text.is_empty())
}

fn list(value: Option<&Value>) -> Vec<&Value> {
    match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(item) => vec![item],
    }
}

/// The five published bands of the 1 to 99 score, `None` for a score outside them.
fn band(score: &str) -> Option<&'static str> {
    if score.is_empty() || score.len() > 2 || !score.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value: usize = score.parse().ok().filter(|value| *value > 0)?;
    ["informational", "planned", "minor", "significant", "major"]
        .get(value / 20)
        .copied()
}

fn matches_shape(text: &str, shape: &str) -> bool {
    text.len() == shape.len()
        && text.bytes().zip(shape.bytes()).all(|(byte, want)| {
            if want == b'0' {
                byte.is_ascii_digit()
            } else {
                byte == want
            }
        })
}

/// A local bound, covering the whole day where only a date is given. `Err` when unreadable.
fn bound(value: Option<&str>, day_clock: &str) -> Result<Option<String>, ()> {
    let Some(text) = trimmed(value) else {
        return Ok(None);
    };
    if matches_shape(text, "0000-00-00") {
        Ok(Some(format!("{text}T{day_clock}")))
    } else if matches_shape(text, "0000-00-00T00:00:00") {
        Ok(Some(text.to_string()))
    } else {
        Err(())
    }
}

fn is_equipment(impact: &str) -> bool {
    let lower = impact.to_ascii_lowercase();
    ["elevator", "escalator", "accessibility"]
        .iter()
        .any(|word| {
            lower.strip_prefix(word).is_some_and(|rest| {
                !rest.starts_with(|next: char| next.is_ascii_alphanumeric() || next == '_')
            })
        })
}

/// One alert, and whether part of it could not be read.
fn read(value: &Value) -> Option<(Value, bool)> {
    let row = Row::deserialize(value).ok()?;
    let id = trimmed(Some(&row.alert_id))?;
    let title = trimmed(Some(&row.headline))?;
    let impact = row.impact.trim_matches(is_js_space);
    let mut partial = false;
    let mut network_wide = false;
    let mut routes: Vec<String> = Vec::new();
    let mut targets: Vec<(bool, String)> = Vec::new();
    let services = list(Some(&row.impacted_service.service));
    partial |= services.is_empty();
    for entry in services {
        let service = Service::deserialize(entry).ok();
        let service_id = service
            .as_ref()
            .and_then(|service| trimmed(Some(&service.service_id)));
        let kind = service
            .as_ref()
            .map(|service| service.service_type.as_str());
        match (kind, service_id) {
            (Some("R" | "B"), Some(route)) => targets.push((false, route.to_string())),
            (Some("T"), Some(stop)) => targets.push((true, stop.to_string())),
            (kind, _) => {
                network_wide = true;
                partial |= kind != Some("X");
            }
        }
    }
    let equipment = is_equipment(impact);
    if network_wide {
        targets.clear();
    } else if equipment && targets.iter().any(|(is_stop, _)| *is_stop) {
        targets.retain(|(is_stop, _)| *is_stop);
    }
    for (is_stop, route) in &targets {
        if !is_stop && !routes.contains(route) {
            routes.push(route.clone());
        }
    }
    let severity = band(&row.severity_score);
    partial |= severity.is_none();
    let mut period = Map::new();
    let is_open = row.tbd.as_deref() == Some("1");
    for (name, value, clock) in [
        ("start", row.event_start.as_deref(), "00:00:00"),
        (
            "end",
            row.event_end.as_deref().filter(|_| !is_open),
            "23:59:59",
        ),
    ] {
        match bound(value, clock) {
            Ok(Some(stamp)) => {
                period.insert(name.to_string(), json!(stamp));
            }
            Ok(None) => {}
            Err(()) => partial = true,
        }
    }
    let body = row.full_description.as_ref();
    let description = trimmed(body.and_then(|body| body.text.as_deref()))
        .or_else(|| trimmed(row.short_description.as_deref()))
        .unwrap_or(title);
    let mut alert = json!({
        "id": id,
        "title": title,
        "description": description,
        "category": impact,
        "effect": if equipment { "ACCESSIBILITY_ISSUE" } else { "UNKNOWN_EFFECT" },
        "routes": routes,
        "targets": targets
            .iter()
            .map(|(is_stop, id)| if *is_stop { json!({"stopId": id}) } else { json!({"routeId": id}) })
            .collect::<Vec<_>>(),
        "activePeriod": period,
    });
    if let Some(severity) = severity {
        alert["severity"] = json!(severity);
    }
    if targets.iter().any(|(is_stop, _)| !is_stop) {
        alert["stopScoped"] = json!(false);
    }
    Some((alert, partial))
}

/// Reads the Chicago Transit Authority's alerts API; see `scoredServiceAlerts.ts`.
pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let board = &payload["CTAAlerts"];
    let code = board["ErrorCode"]
        .as_str()
        .ok_or_else(|| invalid("Unrecognized alert board"))?;
    if code == NO_ALERTS {
        return Ok(json!({"alerts": [], "partial": false}));
    }
    let rows = list(board.get("Alert"));
    if code != "0" || rows.is_empty() {
        return Err(invalid("Alert board did not answer"));
    }
    let read: Vec<_> = rows.iter().map(|row| read(row)).collect();
    let partial = read
        .iter()
        .any(|row| row.as_ref().is_none_or(|(_, partial)| *partial));
    let alerts: Vec<_> = read.into_iter().flatten().map(|(alert, _)| alert).collect();
    if alerts.is_empty() {
        return Err(invalid("No readable alert on the board"));
    }
    Ok(json!({"alerts": alerts, "partial": partial}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/scored-service-alerts/contract.json"
        ))
        .unwrap();
        assert_eq!(normalize(&contract["input"]).unwrap(), contract["output"]);
        let board = |code: &str| json!({"CTAAlerts": {"ErrorCode": code, "Alert": []}});
        assert_eq!(
            normalize(&board("25")).unwrap(),
            json!({"alerts": [], "partial": false})
        );
        assert!(normalize(&board("0")).is_err());
        assert!(normalize(&board("900")).is_err());
    }
}
