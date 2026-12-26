//! Twin of the Core normalizer for lists of GTFS-RT-named alerts.
use super::{generic_json::token, strip_html::is_js_space};
use serde_json::{Value, json};
use std::{io, sync::LazyLock};

/// GTFS-RT `Effect` names.
const EFFECTS: [&str; 11] = [
    "NO_SERVICE",
    "REDUCED_SERVICE",
    "SIGNIFICANT_DELAYS",
    "DETOUR",
    "ADDITIONAL_SERVICE",
    "MODIFIED_SERVICE",
    "OTHER_EFFECT",
    "UNKNOWN_EFFECT",
    "STOP_MOVED",
    "NO_EFFECT",
    "ACCESSIBILITY_ISSUE",
];
static INSTANT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-5][0-9](?:\.[0-9]{1,3})?Z$",
    )
    .unwrap()
});

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim_matches(is_js_space).to_owned(),
        Value::Number(_) => token(value),
        _ => String::new(),
    }
}
/// Whole epoch seconds from 2001 to 2286, so a millisecond or placeholder value is refused.
fn epoch_seconds(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|seconds| seconds.fract() == 0.0 && (1e9..1e10).contains(seconds))
        .map(|seconds| seconds as i64)
}
/// Epoch of a published bound: none when unstated, an error when unreadable.
fn instant(value: &Value) -> Result<Option<i64>, ()> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) if text.is_empty() => Ok(None),
        Value::String(text) if INSTANT.is_match(text) => chrono::DateTime::parse_from_rfc3339(text)
            .map(|date| Some(date.timestamp_millis()))
            .map_err(|_| ()),
        _ => epoch_seconds(value)
            .map(|seconds| Some(seconds * 1000))
            .ok_or(()),
    }
}

/// The records of a bare list, or of a `{status: "success", data: [...]}` answer.
fn records(payload: &Value) -> Option<&Vec<Value>> {
    match payload {
        // Any other answer is an outage, never an empty board.
        Value::Object(answer) if answer.get("status")?.as_str()? == "success" => {
            answer.get("data")?.as_array()
        }
        _ => payload.as_array(),
    }
}

pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let items = records(payload).ok_or_else(|| io::Error::other("Unrecognized alert list"))?;
    // Nothing in the format tells a quiet board from a broken export.
    let mut partial = items.is_empty();
    let mut alerts = Vec::new();
    let mut withdrawn = 0;
    for item in items {
        if !item["deletedAt"].is_null() {
            withdrawn += 1;
            continue;
        }
        let description = text(&item["descriptionText"]);
        let mut title = text(&item["headerText"]);
        if title.is_empty() {
            title = description
                .split('\n')
                .next()
                .unwrap_or_default()
                .trim_matches(is_js_space)
                .to_owned();
        }
        // One bad record must not hide the others.
        if title.is_empty() {
            partial = true;
            continue;
        }
        let entities: Vec<_> = list(&item["informedEntities"])
            .iter()
            .map(|entity| (text(&entity["routeId"]), text(&entity["stopId"])))
            .collect();
        // A selector naming neither covers the whole operator, whatever sits beside it.
        let operator_wide = entities
            .iter()
            .any(|(route, stop)| route.is_empty() && stop.is_empty());
        let scope: &[_] = if operator_wide { &[] } else { &entities };
        let mut routes: Vec<&str> = Vec::new();
        let mut targets = Vec::new();
        for (route, stop) in scope {
            let mut target = json!({});
            if !route.is_empty() {
                target["routeId"] = json!(route);
                if !routes.contains(&route.as_str()) {
                    routes.push(route);
                }
            }
            if !stop.is_empty() {
                target["stopId"] = json!(stop);
            }
            targets.push(target);
        }
        let stops = scope.iter().filter(|(_, stop)| !stop.is_empty()).count();
        let id = text(&item["id"]);
        let effect = text(&item["effect"]);
        // A closure whose editor forgot the stop must not read as the whole operator shut.
        let unplaced_loss = effect == "NO_SERVICE" && targets.is_empty();
        let effect = if EFFECTS.contains(&effect.as_str()) && !unplaced_loss {
            effect.as_str()
        } else {
            "UNKNOWN_EFFECT"
        };
        // Rules can't see selectors, so the category says when no route or no stop was named.
        let category = if targets.is_empty() {
            Some("gtfs-alert-list-unrouted")
        } else if stops == 0 {
            Some("gtfs-alert-list-routes")
        } else {
            None
        };
        let single = [item["activePeriod"].clone()];
        let published = list(&item["activePeriods"]);
        let periods = if published.is_empty() {
            &single
        } else {
            published
        };
        for (index, period) in periods.iter().enumerate() {
            let mut window = json!({});
            match (instant(&period["start"]), instant(&period["end"])) {
                (Ok(start), Ok(end)) if start.is_none() || end.is_none() || end > start => {
                    for (key, bound) in [("start", start), ("end", end)] {
                        let Some(bound) = bound else { continue };
                        window[key] = match epoch_seconds(&period[key])
                            .and_then(|_| chrono::DateTime::from_timestamp_millis(bound))
                        {
                            Some(date) => {
                                json!(date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                            }
                            None => period[key].clone(),
                        };
                    }
                }
                // A period this reader can't trust is left open, so the notice applies now.
                _ => partial = true,
            }
            let mut alert = json!({
                "title": title,
                "effect": effect,
                "routes": routes,
                "targets": targets,
                "activePeriod": window,
            });
            if let Some(category) = category {
                alert["category"] = json!(category);
            }
            if !id.is_empty() {
                alert["id"] = if published.len() > 1 {
                    json!(format!("{id}:{index}"))
                } else {
                    json!(id)
                };
            }
            if !description.is_empty() {
                alert["description"] = json!(description);
            }
            // A route selector beside the stops keeps the notice route-wide.
            if stops > 0 && stops < targets.len() {
                alert["stopScoped"] = json!(false);
            }
            alerts.push(alert);
        }
    }
    if alerts.is_empty() && withdrawn < items.len() {
        return Err(io::Error::other("No readable alert in list"));
    }
    Ok(json!({"alerts":alerts,"partial":partial}))
}
