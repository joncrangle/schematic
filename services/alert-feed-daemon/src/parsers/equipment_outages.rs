//! Twin of `equipmentOutages.ts` for lists of elevators and escalators whose fields the registry names.
use super::{
    generic_json::token,
    strip_html::{is_js_space, strip_html},
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    io,
    sync::LazyLock,
};

const CATEGORY: &str = "equipment-outages";
const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
static PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$").unwrap());
static SENTENCE_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_#-]+(?:\.[A-Za-z0-9_#-]+)*$").unwrap());
static OUTAGES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^There (?:is|are) ([0-9]+) elevators? out of service at this time: (.+)$").unwrap()
});
static ALL_CLEAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i-u:(?:Attention passengers: )?All elevators are in service|There are no elevators out of service(?: at this time)?)\.?(?i-u: Thank you\.?)?$").unwrap()
});
static UNIT: LazyLock<Regex> = LazyLock::new(|| Regex::new("^([A-Z0-9]{4}): (.+)$").unwrap());
static OUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)\bout of service\b").unwrap());
static DENIAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)\b(?:0|zero|no|none|not)\b").unwrap());
static US_STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^([0-9]{2})/([0-9]{2})/([0-9]{4}) (0[1-9]|1[0-2]):([0-9]{2}):([0-9]{2}) ([AP])M$")
        .unwrap()
});
static DAY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("^([0-9]{4})-([0-9]{2})-([0-9]{2})T").unwrap());
static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$").unwrap()
});

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Keep {
    Matching,
    Others,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Prefixes {
    One(String),
    Several(Vec<String>),
}

impl Prefixes {
    fn as_slice(&self) -> &[String] {
        match self {
            Self::One(prefix) => std::slice::from_ref(prefix),
            Self::Several(prefixes) => prefixes,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Share {
    pub prefix: Prefixes,
    pub keep: Keep,
}

/// Where an operator's list keeps each fact. Every path is a field name or a dotted path.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EquipmentFields {
    /// Absent when the response is itself the list.
    pub items: Option<String>,
    pub id: String,
    /// Absent when every unit is an elevator.
    pub r#type: Option<String>,
    pub out_when: Option<String>,
    /// True or `Y` on an outage still to come, which is left out.
    pub planned_when: Option<String>,
    pub station: String,
    pub station_name: Option<String>,
    /// Added as `Elm (A/B)` to a name or code that several stations share.
    pub station_lines: Option<String>,
    #[serde(default)]
    pub station_ids: BTreeMap<String, String>,
    pub station_id_prefix: Option<String>,
    pub location: String,
    pub details: Option<String>,
    pub reason: Option<String>,
    pub since: Option<String>,
    pub returns: Option<String>,
    pub share: Option<Share>,
}

/// For an operator that names every elevator out of service in one sentence.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EquipmentSentence {
    pub items: String,
    pub sentence: String,
}

/// For a response keyed by station code, each holding a list of elevators and one of escalators.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EquipmentByStation {
    pub elevators: String,
    pub escalators: String,
    pub id: String,
    pub location: String,
    pub status: String,
    /// The only status of a unit in service, in any case. A unit with any other is out.
    pub working: String,
    #[serde(default)]
    pub station_ids: BTreeMap<String, String>,
    pub station_id_prefix: Option<String>,
    pub share: Option<Share>,
}

impl EquipmentByStation {
    /// Where the records built from it keep each fact.
    fn fields(&self) -> EquipmentFields {
        EquipmentFields {
            r#type: Some("type".into()),
            station_name: None,
            station_ids: self.station_ids.clone(),
            station_id_prefix: self.station_id_prefix.clone(),
            share: self.share.clone(),
            ..SENTENCE_FIELDS.clone()
        }
    }

    /// Every unit of the response. One without a status is unreadable.
    fn records(&self, payload: &Value) -> Vec<Value> {
        let working = self.working.to_lowercase();
        let mut records = Vec::new();
        for (code, station) in payload.as_object().into_iter().flatten() {
            for (kind, path) in [
                ("elevator", &self.elevators),
                ("escalator", &self.escalators),
            ] {
                let Some(units) = at(station, path).as_array() else {
                    records.push(Value::Null);
                    continue;
                };
                records.extend(units.iter().map(|unit| {
                    let status = text(at(unit, &self.status)).to_lowercase();
                    json!({
                        "unit": at(unit, &self.id),
                        "type": kind,
                        "isOut": (!status.is_empty()).then(|| status != working),
                        "code": code,
                        "place": at(unit, &self.location),
                    })
                }));
            }
        }
        records
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum EquipmentList {
    Sentence(EquipmentSentence),
    ByStation(Box<EquipmentByStation>),
    Fields(Box<EquipmentFields>),
}

impl EquipmentList {
    /// Rejects names the TypeScript manifest schema would reject.
    pub fn is_valid(&self) -> bool {
        match self {
            Self::Sentence(list) => {
                PATH.is_match(&list.items) && SENTENCE_PATH.is_match(&list.sentence)
            }
            Self::ByStation(list) => {
                let paths = [
                    &list.elevators,
                    &list.escalators,
                    &list.id,
                    &list.location,
                    &list.status,
                ];
                paths.into_iter().all(|path| PATH.is_match(path))
                    && !list.working.trim().is_empty()
                    && list.fields().is_valid()
            }
            Self::Fields(list) => list.is_valid(),
        }
    }
}

impl EquipmentFields {
    fn is_valid(&self) -> bool {
        let paths = [
            self.items.as_ref(),
            Some(&self.id),
            self.r#type.as_ref(),
            self.out_when.as_ref(),
            self.planned_when.as_ref(),
            self.station_lines.as_ref(),
            Some(&self.station),
            self.station_name.as_ref(),
            Some(&self.location),
            self.details.as_ref(),
            self.reason.as_ref(),
            self.since.as_ref(),
            self.returns.as_ref(),
        ];
        paths.into_iter().flatten().all(|path| PATH.is_match(path))
            && self
                .station_ids
                .iter()
                .flat_map(|(code, id)| [code, id])
                .chain(self.station_id_prefix.as_ref())
                .chain(self.share.iter().flat_map(|share| share.prefix.as_slice()))
                .all(|name| !name.trim().is_empty())
            && self
                .share
                .as_ref()
                .is_none_or(|share| !share.prefix.as_slice().is_empty())
    }

    /// `None` for a unit another agency shows, from a list several of them share.
    fn station_ids(&self, value: &Value) -> Option<Vec<String>> {
        let mut published = Vec::new();
        let listed = value
            .as_array()
            .map_or(std::slice::from_ref(value), Vec::as_slice);
        for id in listed.iter().map(text) {
            if !id.is_empty() && !published.contains(&id) {
                published.push(id);
            }
        }
        if let Some(Share { prefix, keep }) = &self.share {
            let matching = published
                .iter()
                .filter(|id| prefix.as_slice().iter().any(|own| id.starts_with(own)))
                .count();
            let is_kept = match keep {
                Keep::Matching => matching > 0,
                Keep::Others => published.is_empty() || matching < published.len(),
            };
            if !is_kept {
                return None;
            }
        }
        let prefix = self.station_id_prefix.as_deref().unwrap_or_default();
        Some(
            published
                .into_iter()
                .map(|id| match self.station_ids.get(&id) {
                    Some(own) => own.clone(),
                    None => format!("{prefix}{id}"),
                })
                .collect(),
        )
    }
}

static SENTENCE_FIELDS: LazyLock<EquipmentFields> = LazyLock::new(|| {
    serde_json::from_value(json!({
        "id": "unit",
        "outWhen": "isOut",
        "station": "code",
        "location": "place",
    }))
    .unwrap()
});

fn at<'a>(value: &'a Value, path: &str) -> &'a Value {
    path.split('.').fold(value, |node, key| &node[key])
}
fn field<'a>(value: &'a Value, path: Option<&String>) -> &'a Value {
    path.map_or(&Value::Null, |path| at(value, path))
}
fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim_matches(is_js_space).to_owned(),
        Value::Number(_) => token(value),
        _ => String::new(),
    }
}
/// A field's lines as sentences without their last full stop, so parts can be joined.
fn sentences(value: &Value) -> String {
    strip_html(value.as_str().unwrap_or_default())
        .split('\n')
        .map(|line| line.trim_end_matches('.').trim_matches(is_js_space))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(". ")
}
fn flag(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(flag) => Some(*flag),
        Value::String(text) if text == "Y" => Some(true),
        Value::String(text) if text == "N" => Some(false),
        _ => None,
    }
}
/// A local time as `YYYY-MM-DDTHH:MM:SS`, or nothing in another format.
fn local_stamp(value: &Value) -> String {
    let stamp = text(value);
    let Some(us) = US_STAMP.captures(&stamp) else {
        return if STAMP.is_match(&stamp) {
            stamp
        } else {
            String::new()
        };
    };
    let hour = us[4].parse::<u32>().unwrap_or_default() % 12 + if &us[7] == "P" { 12 } else { 0 };
    format!(
        "{}-{}-{}T{hour:02}:{}:{}",
        &us[3], &us[1], &us[2], &us[5], &us[6]
    )
}
/// The day of a local stamp in words.
fn day_in_words(value: &Value) -> Option<String> {
    let stamp = local_stamp(value);
    let parts = DAY.captures(&stamp)?;
    let month = MONTHS.get(parts[2].parse::<usize>().ok()?.checked_sub(1)?)?;
    let day = parts[3].parse::<u32>().ok()?;
    (1..=31)
        .contains(&day)
        .then(|| format!("{month} {day}, {}", &parts[1]))
}

/// The outages one sentence names, as records. Outage wording that can't be split is kept whole,
/// without a station. Any other wording is unreadable, never an all-clear.
fn sentence_records(value: &Value) -> Vec<Value> {
    let text = strip_html(value.as_str().unwrap_or_default())
        .split(is_js_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if ALL_CLEAR.is_match(&text) {
        return vec![json!({ "isOut": false, "place": text })];
    }
    if let Some(found) = OUTAGES.captures(&text) {
        let units = found[2]
            .split(';')
            .map(|unit| UNIT.captures(unit.trim_matches(is_js_space)))
            .collect::<Option<Vec<_>>>();
        if let Some(units) = units
            && found[1].parse() == Ok(units.len())
        {
            return units
                .iter()
                .map(|unit| {
                    json!({ "isOut": true, "unit": &unit[0], "code": &unit[1], "place": &unit[2] })
                })
                .collect();
        }
    }
    if OUT.is_match(&text) && !DENIAL.is_match(&text) {
        vec![json!({ "isOut": true, "place": text })]
    } else {
        vec![Value::Null]
    }
}

pub fn normalize(payload: &Value, source: &EquipmentList) -> Result<Value, io::Error> {
    match source {
        EquipmentList::Fields(list) => normalize_records(payload, list),
        EquipmentList::ByStation(source) => {
            normalize_records(&Value::Array(source.records(payload)), &source.fields())
        }
        EquipmentList::Sentence(source) => {
            let records = at(payload, &source.items)
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|item| sentence_records(at(item, &source.sentence)))
                .collect();
            normalize_records(&Value::Array(records), &SENTENCE_FIELDS)
        }
    }
}

fn normalize_records(payload: &Value, list: &EquipmentFields) -> Result<Value, io::Error> {
    // Every operator always has a unit to list, so an empty answer is a broken one.
    let records = list
        .items
        .as_ref()
        .map_or(payload, |path| at(payload, path))
        .as_array()
        .filter(|records| !records.is_empty())
        .ok_or_else(|| io::Error::other("No equipment list"))?;
    let mut partial = false;
    let mut readable = 0;
    let mut uses = HashMap::<String, usize>::new();
    let mut alerts = Vec::new();
    for record in records {
        let is_out = match &list.out_when {
            Some(path) => at(record, path).as_bool(),
            None => Some(true),
        };
        let planned = match &list.planned_when {
            Some(path) => flag(at(record, path)),
            None => Some(false),
        };
        // One bad record must not hide the others.
        let (Some(is_out), Some(planned), true) = (is_out, planned, record.is_object()) else {
            partial = true;
            continue;
        };
        if planned {
            readable += 1;
            continue;
        }
        let published = match &list.r#type {
            Some(path) => text(at(record, path)),
            None => "Elevator".into(),
        };
        let (kind, label) = match published.to_lowercase().as_str() {
            "elevator" | "el" => ("elevator", "Elevator"),
            "escalator" | "es" => ("escalator", "Escalator"),
            _ => ("other", published.as_str()),
        };
        let place = sentences(at(record, &list.location));
        let lines = text(field(record, list.station_lines.as_ref()));
        let with_lines = |name: String| {
            if name.is_empty() || lines.is_empty() {
                name
            } else {
                format!("{name} ({lines})")
            }
        };
        let station = with_lines(sentences(field(record, list.station_name.as_ref())));
        let listed = match at(record, &list.station) {
            Value::Array(ids) => json!(ids),
            code => json!(with_lines(text(code))),
        };
        if label.is_empty()
            || (place.is_empty() && station.is_empty() && (listed == "" || listed == json!([])))
        {
            partial = true;
            continue;
        }
        readable += 1;
        if !is_out {
            continue;
        }
        let Some(stations) = list.station_ids(&listed) else {
            continue;
        };
        let mut parts = Vec::new();
        if !place.is_empty() {
            let names_unit = place.to_lowercase().contains(&label.to_lowercase());
            parts.push(if names_unit {
                place
            } else {
                format!("{label}: {place}")
            });
        }
        let details = sentences(field(record, list.details.as_ref()));
        if !details.is_empty() {
            parts.push(details);
        }
        let reason = sentences(field(record, list.reason.as_ref()));
        if !reason.is_empty() && reason.to_lowercase() != "other" {
            parts.push(format!("Reason: {reason}"));
        }
        if let Some(day) = day_in_words(field(record, list.returns.as_ref())) {
            parts.push(format!("Estimated return to service: {day}"));
        }
        let title = if station.is_empty() {
            format!("{label} out of service")
        } else {
            format!("{station}: {label} out of service")
        };
        let description = (!parts.is_empty()).then(|| format!("{}.", parts.join(". ")));
        let unit = text(at(record, &list.id));
        // One unit number can name both an elevator and an escalator.
        let name = if kind == "other" {
            published.to_lowercase()
        } else {
            kind.to_owned()
        };
        let key = format!("{CATEGORY}:{name}:{unit}");
        let times = uses.entry(key.clone()).or_default();
        *times += 1;
        let mut alert = json!({
            "title": title,
            "effect": "ACCESSIBILITY_ISSUE",
            "category": CATEGORY,
            "targets": stations.iter().map(|id| json!({ "stopId": id })).collect::<Vec<_>>(),
            "equipmentOutages": [{
                "id": if unit.is_empty() { label } else { unit.as_str() },
                "type": kind,
                "equipment": label,
                "location": station,
                "rawText": description
                    .as_ref()
                    .map_or_else(|| title.clone(), |description| format!("{title}. {description}")),
            }],
        });
        if !unit.is_empty() {
            alert["id"] = json!(if *times > 1 {
                format!("{key}:{times}")
            } else {
                key
            });
        }
        if let Some(description) = description {
            alert["description"] = json!(description);
        }
        let since = local_stamp(field(record, list.since.as_ref()));
        if !since.is_empty() {
            alert["start_time"] = json!(format!("{since}Z"));
        }
        alerts.push(alert);
    }
    if readable == 0 {
        return Err(io::Error::other("No readable equipment"));
    }
    Ok(json!({ "alerts": alerts, "partial": partial }))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    list: &EquipmentList,
) -> Result<crate::agencies::ScrapeOutcome, Box<dyn std::error::Error + Send + Sync>> {
    let response = client.get(url).send().await?.error_for_status()?;
    let bytes = response.bytes().await?;
    let normalized = normalize(&serde_json::from_slice(&bytes)?, list)?;
    Ok(crate::agencies::ScrapeOutcome {
        bytes,
        partial: normalized["partial"] == true,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/equipment-outages/contract.json"
        ))
        .unwrap();
        let read = |case: &Value| {
            let list = &contract["lists"][case["list"].as_str().unwrap()];
            let list: EquipmentList = serde_json::from_value(list.clone()).unwrap();
            assert!(list.is_valid());
            normalize(&case["payload"], &list)
        };
        for case in contract["valid"].as_array().unwrap() {
            assert_eq!(read(case).unwrap(), case["expected"], "{}", case["name"]);
        }
        for case in contract["invalid"].as_array().unwrap() {
            assert!(read(case).is_err(), "{}", case["name"]);
        }
    }
}
