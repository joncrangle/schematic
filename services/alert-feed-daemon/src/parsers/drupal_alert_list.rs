//! Twin of `drupalAlertListParser.ts` for Drupal alert list pages.
use super::news_flash_notices::{ascii_regex, is_complete, rfc3339};
use super::strip_html::{collapse_line, strip_html};
use crate::agencies::ScrapeOutcome;
use bytes::Bytes;
use ego_tree::NodeId;
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{error::Error, io};

const CATEGORY: &str = "drupal-alert-list";
const INERT: &str = "script, style, template, noscript";
const MEDIA: &str = "img, iframe, video, audio, object, embed, svg, canvas";
const ALERT_LIST: &str = "ul.alert-list";
const LIST_ROW: &str = "ul.alert-list > li";
const BANNER: &str = "article.node--type-alert";
const PAGER: &str = ".pager, .pagination";
const MESSAGE_SLOT: &str = "[data-drupal-messages-fallback]";

fn selector(pattern: &str) -> Selector {
    Selector::parse(pattern).unwrap()
}

fn within<'a>(root: ElementRef<'a>, pattern: &str) -> Vec<ElementRef<'a>> {
    root.select(&selector(pattern)).collect()
}

fn element_at(document: &Html, id: NodeId) -> ElementRef<'_> {
    document
        .tree
        .get(id)
        .and_then(ElementRef::wrap)
        .expect("node ids come from this document")
}

/// Detaches every descendant element of `root` that `drop` names, judged on the intact tree.
fn prune(document: &mut Html, root: NodeId, drop: impl Fn(ElementRef<'_>) -> bool) {
    let dropped: Vec<_> = element_at(document, root)
        .descendants()
        .skip(1)
        .filter_map(ElementRef::wrap)
        .filter(|element| drop(*element))
        .map(|element| element.id())
        .collect();
    for id in dropped {
        if let Some(mut node) = document.tree.get_mut(id) {
            node.detach();
        }
    }
}

fn plain(element: ElementRef<'_>) -> String {
    collapse_line(&strip_html(&element.html()))
}

fn has_media(element: ElementRef<'_>) -> bool {
    !within(element, MEDIA).is_empty()
}

/// Keeps safe source links readable without treating page HTML as trusted.
fn formatted(element: ElementRef<'_>, source: &str) -> String {
    match element.value().name() {
        "br" => return " ".into(),
        "a" => {
            let label = strip_html(&element.html()).replace(['[', ']'], "");
            if let Some(url) = element
                .value()
                .attr("href")
                .filter(|href| !href.is_empty())
                .and_then(|href| reqwest::Url::parse(source).ok()?.join(href).ok())
                .filter(|url| matches!(url.scheme(), "http" | "https"))
            {
                return format!(
                    "[{label}]({})",
                    url.as_str().replace('(', "%28").replace(')', "%29")
                );
            }
            return label;
        }
        _ => {}
    }
    let mut text = String::new();
    for child in element.children() {
        if let Some(child) = ElementRef::wrap(child) {
            text.push_str(&formatted(child, source));
        } else if let Node::Text(value) = child.value() {
            text.push_str(value);
        }
    }
    if matches!(element.value().name(), "li" | "p") {
        text.push(' ');
    }
    text
}

/// Wording is never read for scope, impact or timing; manifest rules rate the category.
fn notice(source: &str, title: &str, body: &str) -> Value {
    let key = if body.is_empty() { title } else { body };
    let mut hash = 0xcbf29ce484222325u64;
    let content = serde_json::to_string(key).expect("notice text serializes");
    for byte in format!("{source}\0{content}").bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let separator = if body.is_empty() { "" } else { "\n" };
    json!({
        "id": format!("{CATEGORY}-{hash:016x}"),
        "title": title,
        "description": format!("{body}{separator}[Notice]({source})"),
        "effect": "UNKNOWN_EFFECT",
        "category": CATEGORY,
        "routes": [],
        "stopScoped": false,
        "start_time": rfc3339(0),
        "expires_at": Value::Null,
    })
}

/// Returns the notices and whether anything could only be partly read.
pub fn decode(html: &str, source: &str) -> Result<(Value, bool), io::Error> {
    if !is_complete(html) {
        return Err(io::Error::other("Truncated advisory page"));
    }
    let mut document = Html::parse_document(html);
    // Inert content is never shown, so it is neither a notice nor part of one.
    let inert = selector(INERT);
    let root = document.root_element().id();
    prune(&mut document, root, |element| inert.matches(&element));
    let page = document.root_element();
    let mains = within(page, "main");
    let &[main] = mains.as_slice() else {
        return Err(io::Error::other("No main content; recovery is unconfirmed"));
    };
    let headings = within(main, "h1");
    let page_title = headings.first().copied().map(plain).unwrap_or_default();
    // Only a lone heading styled as the page title is surely that title; any other heading
    // may carry a notice.
    let title_heading = match headings.as_slice() {
        &[heading]
            if heading.value().classes().any(|class| class == "title") && !has_media(heading) =>
        {
            Some(heading.id())
        }
        _ => None,
    };
    if page_title.is_empty() {
        return Err(io::Error::other("No page title; recovery is unconfirmed"));
    }
    let mut partial = !within(main, PAGER).is_empty();
    // A route counting alerts that the list may not carry cannot confirm a complete board.
    partial |= within(page, ".alert-count")
        .iter()
        .any(|count| count.value().attr("data-count").map(str::trim) != Some("0"));

    // Kept apart from `partial`, which `read` borrows until its last call.
    let mut unread = false;
    let mut alerts: Vec<Value> = Vec::new();
    let mut listed: Vec<String> = Vec::new();
    let mut read = |element: ElementRef<'_>,
                    alerts: &mut Vec<Value>,
                    listed: &mut Vec<String>|
     -> Result<(), io::Error> {
        let text = plain(element);
        let media = has_media(element);
        if text.is_empty() && !media {
            return Err(io::Error::other("Empty advisory entry"));
        }
        // An image cannot be read, only pointed to.
        partial |= media;
        let headline = within(element, "strong")
            .first()
            .copied()
            .map(plain)
            .unwrap_or_default();
        let title = if !headline.is_empty() && text.starts_with(&headline) {
            headline.as_str()
        } else {
            page_title.as_str()
        };
        alerts.push(notice(
            source,
            title,
            &collapse_line(&formatted(element, source)),
        ));
        listed.push(text);
        Ok(())
    };

    for list in within(main, ALERT_LIST) {
        let items: Vec<_> = list
            .children()
            .filter_map(ElementRef::wrap)
            .filter(|child| child.value().name() == "li")
            .collect();
        if items.is_empty() {
            return Err(io::Error::other(
                "Empty advisory list; recovery is unconfirmed",
            ));
        }
        for item in items {
            read(item, &mut alerts, &mut listed)?;
        }
    }
    for banner in within(page, BANNER) {
        let text = plain(banner);
        if text.is_empty() || !listed.iter().any(|entry| entry.contains(&text)) {
            read(banner, &mut alerts, &mut listed)?;
        } else if has_media(banner) {
            unread = true;
        }
    }

    // Alert blocks outside `main` can carry markup the banner article rule does not know.
    let main = main.id();
    let blocks: Vec<_> = within(page, ".view-alerts")
        .into_iter()
        .filter(|block| !block.ancestors().any(|node| node.id() == main))
        .map(|block| block.id())
        .collect();
    let banner = selector(BANNER);
    for id in blocks {
        prune(&mut document, id, |element| banner.matches(&element));
        let block = element_at(&document, id);
        if !plain(block).is_empty() || has_media(block) {
            unread = true;
            read(block, &mut alerts, &mut listed)?;
        }
    }

    let pager = selector(PAGER);
    let message_slot = selector(MESSAGE_SLOT);
    let rows = selector(&format!("{LIST_ROW}, {BANNER}"));
    prune(&mut document, main, |element| {
        Some(element.id()) == title_heading
            || pager.matches(&element)
            || (message_slot.matches(&element) && plain(element).is_empty() && !has_media(element))
            || rows.matches(&element)
    });
    let main = element_at(&document, main);
    let rest = plain(main);
    let media = has_media(main);
    if ascii_regex(r"^No current service alerts\.?$").is_match(&rest) && !media {
        // The empty sentence beside a notice is a contradiction.
        partial |= !alerts.is_empty();
    } else if !rest.is_empty() || media {
        partial = true;
        alerts.push(notice(
            source,
            &page_title,
            &collapse_line(&formatted(main, source)),
        ));
    } else if alerts.is_empty() {
        return Err(io::Error::other(
            "No advisory list or empty state; recovery is unconfirmed",
        ));
    }
    Ok((json!(alerts), partial || unread))
}

pub async fn scrape(
    client: &crate::upstream::Client,
    url: &str,
) -> Result<ScrapeOutcome, Box<dyn Error + Send + Sync>> {
    let html = String::from_utf8(client.download(url, 8 * 1024 * 1024).await?.to_vec())?;
    let (alerts, partial) = decode(&html, url).map_err(|_| crate::upstream::Failure::Decode)?;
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
    fn test_matches_the_shared_drupal_alert_list_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/drupal-alert-list/contract.json"
        ))
        .unwrap();
        for entry in contract["cases"].as_array().unwrap() {
            let result = super::decode(
                entry["html"].as_str().unwrap(),
                contract["source"].as_str().unwrap(),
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
                    json!({
                        "id": notice["id"],
                        "title": notice["title"],
                        "description": notice["description"],
                        "effect": notice["effect"],
                        "category": notice["category"],
                        "routes": notice["routeIds"],
                        "stopScoped": notice["stopScoped"],
                        "start_time": "1970-01-01T00:00:00Z",
                        "expires_at": null,
                    })
                })
                .collect();
            assert_eq!(alerts, json!(expected), "{}", entry["name"]);
            assert_eq!(partial, entry["partial"] == true, "{}", entry["name"]);
        }
    }
}
