//! Twin of `cmsCollapsibleNotices.ts` for the collapsible panels of a CMS page document.
use super::strip_html::{collapse_line as collapse, strip_html};
use scraper::{ElementRef, Html, Node, Selector};
use serde_json::{Value, json};
use std::{collections::BTreeSet, io};

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_owned())
}

fn has_class(element: ElementRef<'_>, name: &str) -> bool {
    element.value().classes().any(|class| class == name)
}

fn text_of(element: ElementRef<'_>) -> String {
    strip_html(&element.html())
}

fn descendants<'a>(element: ElementRef<'a>) -> impl Iterator<Item = ElementRef<'a>> {
    element.descendants().skip(1).filter_map(ElementRef::wrap)
}

fn walk<'a>(element: ElementRef<'a>, panels: &mut Vec<ElementRef<'a>>, partial: &mut bool) {
    for node in element.children() {
        if let Node::Text(text) = node.value() {
            *partial |= !collapse(text).is_empty();
        } else if let Some(child) = ElementRef::wrap(node) {
            let tag = child.value().name();
            if has_class(child, "collapsible-item") {
                panels.push(child);
            } else if !matches!(tag, "h1" | "script" | "style") {
                *partial |= matches!(tag, "img" | "iframe");
                walk(child, panels, partial);
            }
        }
    }
}

fn link_line(anchor: ElementRef<'_>) -> Option<String> {
    let url = reqwest::Url::parse(anchor.value().attr("href")?).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let label = collapse(&text_of(anchor).replace(['[', ']'], ""));
    let label = if label.is_empty() {
        url.host_str()?
    } else {
        &label
    };
    let href = url.as_str().replace('(', "%28").replace(')', "%29");
    Some(format!("[{label}]({href})"))
}

/// Content outside the panels marks the read partial, and a page with no panels fails.
pub fn normalize(payload: &Value) -> Result<Value, io::Error> {
    let content = payload
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("Missing page content"))?;
    let fragment = Html::parse_fragment(content);
    let mut panels = Vec::new();
    let mut partial = false;
    walk(fragment.root_element(), &mut panels, &mut partial);
    if panels.is_empty() {
        return Err(invalid("No recognizable notices; recovery is unconfirmed"));
    }
    let anchors = Selector::parse("a").map_err(|_| invalid("Invalid selector"))?;

    let mut ids = BTreeSet::new();
    let mut alerts = Vec::new();
    for panel in panels {
        let part = |name: &str| {
            descendants(panel)
                .filter(|element| has_class(*element, name))
                .collect::<Vec<_>>()
        };
        let headings = part("collapsible-item-title");
        let bodies = part("collapsible-item-body");
        let ([heading], [body]) = (headings.as_slice(), bodies.as_slice()) else {
            return Err(invalid("Unreadable notice panel"));
        };
        let title = collapse(&text_of(*heading));
        if title.is_empty() || !part("collapsible-item").is_empty() {
            return Err(invalid("Unreadable notice panel"));
        }
        let anchor_id = collapse(panel.value().attr("id").unwrap_or_default());
        let id = format!(
            "cms-notice:{}",
            if anchor_id.is_empty() {
                &title
            } else {
                &anchor_id
            }
        );
        if !ids.insert(id.clone()) {
            return Err(invalid("Repeated notice identity"));
        }
        let text = text_of(*body);
        let links: Vec<_> = body.select(&anchors).filter_map(link_line).collect();
        partial |= text.is_empty() && links.is_empty();
        let description = std::iter::once(text)
            .chain(links)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let mut alert = json!({"id": id, "title": title});
        if !description.is_empty() {
            alert["description"] = json!(description);
        }
        alerts.push(alert);
    }
    Ok(json!({"alerts": alerts, "partial": partial}))
}
