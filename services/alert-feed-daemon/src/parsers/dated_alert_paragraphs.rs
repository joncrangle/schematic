//! Twin of `datedAlertParagraphsParser.ts` for boards of paragraphs that open with a stamp.
use super::heading_notices::has_whole_token;
use super::news_flash_notices::{ascii_regex, is_complete, rfc3339};
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use regex::Regex;
use reqwest::Url;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    io,
};

const CATEGORY: &str = "dated-alert-paragraphs";
const INERT: [&str; 8] = [
    "script", "style", "template", "noscript", "form", "nav", "footer", "aside",
];
const MEDIA: [&str; 6] = ["img", "iframe", "video", "object", "embed", "svg"];
const LIST: &str = r"[0-9]+[a-z]?(?:(?: ?, ?(?:and )?| and | ?& ?)[0-9]+[a-z]?)*";

type RouteNames = BTreeMap<String, Vec<String>>;

fn is_inert(element: &ElementRef<'_>) -> bool {
    INERT.contains(&element.value().name())
}

/// Descendant elements in document order, without inert subtrees.
fn elements<'a>(root: ElementRef<'a>, found: &mut Vec<ElementRef<'a>>) {
    for child in root.children().filter_map(ElementRef::wrap) {
        if !is_inert(&child) {
            found.push(child);
            elements(child, found);
        }
    }
}

fn descendants(root: ElementRef<'_>) -> Vec<ElementRef<'_>> {
    let mut found = Vec::new();
    elements(root, &mut found);
    found
}

fn lines(element: ElementRef<'_>) -> Vec<String> {
    strip_html(&element.html())
        .split('\n')
        .map(collapse_line)
        .filter(|line| !line.is_empty())
        .collect()
}

fn stamp() -> Regex {
    ascii_regex(r"^([0-9]{1,2}/[0-9]{1,2}/20[0-9]{2} [0-9]{1,2}:[0-9]{2} [AP]M) ?- ?((?u:.)*)$")
}

fn is_stamped(element: ElementRef<'_>) -> bool {
    element.value().name() == "p"
        && lines(element)
            .first()
            .is_some_and(|line| stamp().is_match(line))
}

fn identity(value: &str) -> String {
    let hash = value.bytes().fold(2_166_136_261_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(16_777_619)
    });
    format!("{hash:08x}")
}

fn links(element: ElementRef<'_>, source: &str) -> Vec<String> {
    descendants(element)
        .into_iter()
        .filter(|anchor| anchor.value().name() == "a")
        .filter_map(|anchor| anchor.value().attr("href"))
        .map(str::trim)
        .filter(|href| !href.is_empty())
        .filter_map(|href| Url::parse(source).ok()?.join(href).ok())
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .map(|url| {
            let url = url.as_str().replace('(', "%28").replace(')', "%29");
            format!("[Notice]({url})")
        })
        .collect()
}

/// Scope comes only from a headline that ends by naming its routes, all of them
/// declared. Anything else stays network-wide, so a notice never narrows on a guess.
fn route_scope(headline: &str, body: &str, route_names: &RouteNames) -> Vec<String> {
    let resolve = |token: &str| {
        route_names
            .iter()
            .find(|(id, names)| {
                std::iter::once(*id)
                    .chain(names.iter())
                    .any(|name| name.to_lowercase() == token.to_lowercase())
            })
            .map(|(id, _)| id.clone())
    };
    let token = ascii_regex(r"[0-9]+[a-z]?");
    let headline_routes =
        ascii_regex(&format!(r"^(?u:[^0-9])*\bon routes? ({LIST})$")).captures(headline);
    let Some(listed) = headline_routes else {
        return Vec::new();
    };
    if ascii_regex(r"\broutes?\b").find_iter(headline).count() != 1
        || ascii_regex(r"\b(?:all|but|every|except|other)\b").is_match(headline)
        || ascii_regex(r"\b(?:all|every) (?:[a-z]+ )?(?:routes?|buses|service)\b|system-?wide")
            .is_match(body)
    {
        return Vec::new();
    }
    let mut ids = BTreeSet::new();
    for found in token.find_iter(&listed[1]) {
        let Some(id) = resolve(found.as_str()) else {
            return Vec::new();
        };
        ids.insert(id);
    }
    for (id, names) in route_names {
        if names
            .iter()
            .any(|name| !name.trim().is_empty() && has_whole_token(body, name.trim()))
        {
            ids.insert(id.clone());
        }
    }
    for mention in ascii_regex(&format!(r"\broutes?:? ({LIST})")).captures_iter(body) {
        ids.extend(
            token
                .find_iter(&mention[1])
                .filter_map(|found| resolve(found.as_str())),
        );
    }
    ids.into_iter().collect()
}

struct Board<'a> {
    source: &'a str,
    route_names: &'a RouteNames,
    notices: Vec<(String, Value)>,
    partial: bool,
}

impl Board<'_> {
    fn add(&mut self, title: &str, description: &str, routes: Vec<String>) {
        let id = format!(
            "{}#{}",
            self.source,
            identity(&format!("{title}\n{description}"))
        );
        let mut alert = json!({
            "id": id,
            "title": title,
            "effect": "UNKNOWN_EFFECT",
            "category": CATEGORY,
            "routes": routes,
            "stopScoped": false,
            "start_time": rfc3339(0),
        });
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        match self.notices.iter_mut().find(|(known, _)| *known == id) {
            Some(existing) => existing.1 = alert,
            None => self.notices.push((id, alert)),
        }
    }

    fn stamped(&mut self, element: ElementRef<'_>) {
        let lines = lines(element);
        let Some(found) = lines.first().and_then(|line| stamp().captures(line)) else {
            return;
        };
        let posted = found[1].to_owned();
        let body: Vec<&str> = std::iter::once(found.get(2).map_or("", |m| m.as_str()))
            .chain(lines.iter().skip(1).map(String::as_str))
            .filter(|line| !line.is_empty())
            .collect();
        let first = body.first().copied().unwrap_or_default();
        let headed = ascii_regex(r"^((?u:[^:])+):(?: ((?u:.)*))?$").captures(first);
        let title = match &headed {
            Some(headed) => headed.get(1).map_or("", |m| m.as_str()),
            None if first.is_empty() => posted.as_str(),
            None => first,
        };
        let remainder: Vec<&str> = headed
            .as_ref()
            .and_then(|headed| headed.get(2))
            .map(|m| m.as_str())
            .into_iter()
            .chain(body.iter().skip(1).copied())
            .filter(|line| !line.is_empty())
            .collect();
        let routes = if headed.is_some() {
            route_scope(title, &remainder.join(" "), self.route_names)
        } else {
            Vec::new()
        };
        let description = remainder
            .iter()
            .map(|line| (*line).to_owned())
            .chain(links(element, self.source))
            .chain(std::iter::once(posted.clone()))
            .collect::<Vec<_>>()
            .join("\n");
        self.add(title, &description, routes);
    }

    /// Reads one child of a board: a notice, a wrapper of notices, or loose content.
    fn read(&mut self, element: ElementRef<'_>) {
        if is_inert(&element) {
            return;
        }
        if is_stamped(element) {
            return self.stamped(element);
        }
        let inner = descendants(element);
        if inner.iter().any(|child| is_stamped(*child)) {
            return self.children(element);
        }
        let lines = lines(element);
        let media = std::iter::once(&element)
            .chain(inner.iter())
            .any(|child| MEDIA.contains(&child.value().name()));
        self.partial |= media;
        if let Some((title, rest)) = lines.split_first() {
            let description = rest
                .iter()
                .cloned()
                .chain(links(element, self.source))
                .collect::<Vec<_>>()
                .join("\n");
            self.add(title, &description, Vec::new());
        } else if media {
            // A picture of an advisory cannot be read, only pointed to.
            let description = format!("[Notice]({})", self.source);
            self.add("Service alert", &description, Vec::new());
        }
    }

    fn children(&mut self, element: ElementRef<'_>) {
        for child in element.children() {
            if let Some(child) = ElementRef::wrap(child) {
                self.read(child);
            } else if let Node::Text(text) = child.value() {
                let text = collapse_line(text);
                if !text.is_empty() {
                    self.add(&text, "", Vec::new());
                }
            }
        }
    }
}

/// Returns the notices and whether any content could not be read.
pub fn decode(
    html: &str,
    source: &str,
    route_names: &RouteNames,
) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated alert page"));
    }
    let document = Html::parse_document(html);
    let selector = Selector::parse("main").unwrap();
    let Some(main) = document.select(&selector).find(|main| {
        !main
            .ancestors()
            .filter_map(ElementRef::wrap)
            .any(|ancestor| is_inert(&ancestor))
    }) else {
        return Err(io::Error::other("Missing main service content"));
    };
    let mut boards: Vec<ElementRef<'_>> = Vec::new();
    for paragraph in descendants(main).into_iter().filter(|p| is_stamped(*p)) {
        if let Some(parent) = paragraph.parent().and_then(ElementRef::wrap)
            && !boards.iter().any(|board| board.id() == parent.id())
        {
            boards.push(parent);
        }
    }
    if boards.is_empty() {
        return Err(io::Error::other(
            "No dated alert notices; recovery is unconfirmed",
        ));
    }
    let mut reader = Board {
        source,
        route_names,
        notices: Vec::new(),
        partial: false,
    };
    for board in &boards {
        // A board inside another board is already read by the outer walk.
        let nested = board
            .ancestors()
            .any(|ancestor| boards.iter().any(|other| other.id() == ancestor.id()));
        if !nested {
            reader.children(*board);
        }
    }
    let alerts: Vec<Value> = reader.notices.into_iter().map(|(_, alert)| alert).collect();
    Ok((json!(alerts), reader.partial))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
    route_names: &RouteNames,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (alerts, partial) =
        decode(&html, url, route_names).map_err(|_| crate::upstream::Failure::Decode)?;
    Ok(ScrapeOutcome {
        bytes: Bytes::from(serde_json::to_vec(&alerts)?),
        partial,
        content_type: "application/json",
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn test_matches_the_shared_dated_alert_paragraphs_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/dated-alert-paragraphs/contract.json"
        ))
        .unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let names = serde_json::from_value(contract["routeNames"].clone()).unwrap();
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
                &names,
            );
            if entry["error"] == true {
                assert!(result.is_err(), "{}", entry["name"]);
                continue;
            }
            let (alerts, partial) = result.unwrap();
            let expected: Vec<_> = entry["notices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|notice| {
                    let mut alert = json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "effect": notice["effect"],
                        "category": notice["category"],
                        "routes": notice["routeIds"],
                        "stopScoped": notice["stopScoped"],
                        "start_time": super::rfc3339(notice["startsAt"].as_i64().unwrap()),
                    });
                    if let Some(description) = notice.get("description") {
                        alert["description"] = description.clone();
                    }
                    alert
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
