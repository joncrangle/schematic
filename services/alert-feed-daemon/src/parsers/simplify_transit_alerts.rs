//! Twin of the Core Simplify Transit advisory normalizer.
use super::strip_html::is_js_space;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::io;

#[derive(Deserialize)]
struct Text {
    text: Option<String>,
    language: Option<String>,
}
#[derive(Deserialize)]
struct Entity {
    route_id: Option<Value>,
    stop_id: Option<Value>,
    trip_id: Option<Value>,
}
#[derive(Deserialize)]
struct Period {
    start: Option<Value>,
    end: Option<Value>,
}
#[derive(Deserialize)]
struct Notice {
    uuid: String,
    effect: Option<Value>,
    #[serde(rename = "severityLevel")]
    severity_level: Option<Value>,
    header_text: Vec<Text>,
    description_text: Option<Vec<Text>>,
    informed_entity: Vec<Entity>,
    active_period: Vec<Period>,
}
/// GTFS-RT `SeverityLevel`; other values stay unstated.
const SEVERITY: [&str; 4] = ["UNKNOWN_SEVERITY", "INFO", "WARNING", "SEVERE"];
/// GTFS-RT `Effect` names; the shared numeric table leaves STOP_MOVED unnamed.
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
/// The last second of year 9999, which both runtimes print identically.
const LAST_SECOND: i64 = 253_402_300_799;
/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn invalid() -> io::Error {
    io::Error::other("Invalid Simplify Transit advisory")
}
/// An integer written as a JSON number, including `1.0`.
fn int(value: &Option<Value>) -> Result<Option<i64>, io::Error> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| {
                n.as_f64()
                    .filter(|f| f.fract() == 0.0 && f.abs() <= MAX_SAFE as f64)
                    .map(|f| f as i64)
            })
            .filter(|n| n.abs() <= MAX_SAFE)
            .map(Some)
            .ok_or_else(invalid),
        _ => Err(invalid()),
    }
}
fn clean(value: &Option<Value>) -> Result<String, io::Error> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.trim_matches(is_js_space).to_owned()),
        Some(Value::Number(_)) => Ok(int(value)?.map(|n| n.to_string()).unwrap_or_default()),
        _ => Err(invalid()),
    }
}
/// English wins; any other readable language keeps a notice from reading as blank.
fn pick(items: &[Text]) -> String {
    let readable = |t: &&Text| {
        t.text
            .as_deref()
            .is_some_and(|s| !s.trim_matches(is_js_space).is_empty())
    };
    items
        .iter()
        .filter(readable)
        .find(|t| t.language.as_deref() == Some("en"))
        .or_else(|| items.iter().find(readable))
        .and_then(|t| t.text.as_deref())
        .map(|s| s.trim_matches(is_js_space).to_owned())
        .unwrap_or_default()
}
fn instant(seconds: Option<i64>) -> Result<Option<String>, io::Error> {
    let Some(seconds) = seconds else {
        return Ok(None);
    };
    if !(0..=LAST_SECOND).contains(&seconds) {
        return Err(invalid());
    }
    let date = chrono::DateTime::from_timestamp(seconds, 0).ok_or_else(invalid)?;
    Ok(Some(
        date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    ))
}
fn unique(items: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = Vec::new();
    for item in items {
        if !seen.contains(&item) {
            seen.push(item);
        }
    }
    seen
}

/// Structs must be JSON objects; serde would also read them as positional arrays.
fn require_objects(payload: &Value) -> Result<(), io::Error> {
    let notices = payload.as_array().ok_or_else(invalid)?;
    for notice in notices {
        let notice = notice.as_object().ok_or_else(invalid)?;
        for key in [
            "header_text",
            "description_text",
            "informed_entity",
            "active_period",
        ] {
            if let Some(items) = notice.get(key).and_then(Value::as_array)
                && !items.iter().all(Value::is_object)
            {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

pub fn normalize(payload: Value) -> Result<Value, io::Error> {
    require_objects(&payload)?;
    let notices: Vec<Notice> = serde_json::from_value(payload).map_err(|_| invalid())?;
    let mut alerts = Vec::new();
    for notice in notices {
        let id = notice.uuid.trim_matches(is_js_space);
        let title = pick(&notice.header_text);
        if id.is_empty() || title.is_empty() {
            return Err(invalid());
        }
        let description = notice
            .description_text
            .as_deref()
            .map(pick)
            .unwrap_or_default();
        let mut entities = Vec::new();
        for entity in &notice.informed_entity {
            entities.push((
                clean(&entity.route_id)?,
                clean(&entity.stop_id)?,
                clean(&entity.trip_id)?,
            ));
        }
        // An entity naming no route, stop or trip covers the whole operator.
        let whole_operator = entities
            .iter()
            .any(|(route, stop, trip)| route.is_empty() && stop.is_empty() && trip.is_empty());
        let scope: &[_] = if whole_operator { &[] } else { &entities };
        let routes = unique(
            scope
                .iter()
                .filter(|(route, _, _)| !route.is_empty())
                .map(|(route, _, _)| route.clone()),
        );
        let targets: Vec<Value> = scope
            .iter()
            .filter(|(route, stop, _)| !route.is_empty() || !stop.is_empty())
            .map(|(route, stop, _)| {
                let mut target = Map::new();
                if !route.is_empty() {
                    target.insert("routeId".into(), json!(route));
                }
                if !stop.is_empty() {
                    target.insert("stopId".into(), json!(stop));
                }
                Value::Object(target)
            })
            .collect();
        let trips = unique(
            scope
                .iter()
                .filter(|(_, _, trip)| !trip.is_empty())
                .map(|(_, _, trip)| trip.clone()),
        );
        let trip_scoped = !scope.is_empty() && scope.iter().all(|(_, _, trip)| !trip.is_empty());
        let unresolved_trips = super::unrouted_trips::has_unrouted_trip(
            scope
                .iter()
                .map(|(route, _, trip)| (Some(trip.as_str()), Some(route.as_str()))),
        );
        let severity = int(&notice.severity_level)?
            .filter(|level| (1..=4).contains(level))
            .map(|level| SEVERITY[(level - 1) as usize]);
        let effect = int(&notice.effect)?
            .filter(|effect| (1..=11).contains(effect))
            .map_or("UNKNOWN_EFFECT", |effect| EFFECTS[(effect - 1) as usize]);
        let mut periods = Vec::new();
        for period in &notice.active_period {
            periods.push((int(&period.start)?, int(&period.end)?));
        }
        if periods.is_empty() {
            periods.push((None, None));
        }
        let count = periods.len();
        for (index, (start, end)) in periods.into_iter().enumerate() {
            if let (Some(start), Some(end)) = (start, end)
                && end <= start
            {
                return Err(invalid());
            }
            let mut window = json!({});
            if let Some(start) = instant(start)? {
                window["start"] = json!(start);
            }
            if let Some(end) = instant(end)? {
                window["end"] = json!(end);
            }
            let mut alert = json!({
                "id": if count > 1 { format!("{id}:{index}") } else { id.to_owned() },
                "title": title,
                "routes": routes,
                "targets": targets,
                "tripIds": trips,
                "tripScoped": trip_scoped,
                "activePeriod": window,
            });
            if !description.is_empty() {
                alert["description"] = json!(description);
            }
            if let Some(severity) = severity {
                alert["severity"] = json!(severity);
            }
            if unresolved_trips {
                alert["unresolvedTrips"] = json!(true);
            }
            alert["effect"] = json!(effect);
            alerts.push(alert);
        }
    }
    Ok(json!({"alerts":alerts,"partial":false}))
}
