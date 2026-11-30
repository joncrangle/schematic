//! Completeness, scope and service-loss checks for service page notices.
//! Twin of `serviceNoticeWording.ts`.
use regex::Regex;
use std::sync::LazyLock;

/// The category that marks a notice restricting stops while routes keep running.
pub const STOP_NOTICE_CATEGORY: &str = "Stop notice";
/// The category that marks a notice stating that service is lost.
pub const SERVICE_LOSS_CATEGORY: &str = "Service loss";

static CLOSED_DOCUMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)</html\s*>(?:\s|<!--.*?-->)*$").unwrap());
const WORD: &str = r"[\p{L}\p{M}\p{N}_'’]+";
const GAP: &str = r"[\s,&/().\-]+";
/// Deliberately broad: a false loss over-alerts, a missed one hides a disruption.
static SERVICE_LOSS: LazyLock<Regex> = LazyLock::new(|| {
    let patterns = [
        format!(
            r"\b(?:no|without)\b(?:{GAP}{WORD}){{0,8}}?{GAP}(?:services?|servicing|bus(?:es)?|trains?|shuttles?|routes?|transit)\b"
        ),
        format!(
            r"(?:\b(?:not|never|cannot|wont)|n['’]t)\b(?:{GAP}{WORD}){{0,3}}?{GAP}(?:run(?:s|ning)?|operat(?:e|es|ed|ing|ion|ional)|servic(?:e|es|ed|ing)|serv(?:e|es|ed|ing)|provided|offered|available)\b"
        ),
        r"\bsuspen(?:d|ds|ded|ding|sions?)\b".to_owned(),
        r"\bcancel(?:s|ed|led|ing|ling|ations?|lations?)?\b".to_owned(),
        r"\bclos(?:ed|es|ing|ures?)\b".to_owned(),
        r"\b(?:will|shall|to)\s+(?:be\s+)?close\b".to_owned(),
        r"\bout[\s\-]+of[\s\-]+(?:service|operation)\b".to_owned(),
        r"\b(?:discontinu(?:e|es|ed|ing|ation)|halt(?:s|ed|ing)?|unavailable)\b".to_owned(),
        r"\b(?:stop(?:s|ped|ping)?\s+(?:running|operating)|ceas(?:e|es|ed|ing)|shut(?:s|ting)?[\s\-]*downs?)\b"
            .to_owned(),
        r"\bunable\s+to\s+(?:run|operate|serve|provide)\b".to_owned(),
    ];
    Regex::new(&format!("(?i){}", patterns.join("|"))).unwrap()
});
/// Wording that reaches beyond one stop, so a notice carrying it is never stop scoped.
static WIDE: LazyLock<Regex> = LazyLock::new(|| {
    let patterns = [
        r"\b(?:any|all|every|each|both)\s+(?:of\s+)?(?:the\s+)?(?:bus\s+)?(?:stops?|locations?)\b",
        r"\b(?:system|city|network)[\s\-]*wide\b",
        r"\b(?:entire|whole)\s+(?:system|network|city)\b",
        r"\b(?:any|every)where\b",
        r"\bat\s+(?:the\s+)?(?:[0-9]{1,2}(?::[0-9]{2})?\s*[ap]\.?m\b|[0-9]{1,2}:[0-9]{2}\b|(?:noon|midnight|midday|night|dawn|dusk|sunrise|sunset|all\s+(?:times|hours)|any\s+time|this\s+time|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|week(?:day|end)s?|holidays?|christmas|thanksgiving|new\s+year|easter|halloween|independence\s+day|memorial\s+day|labor\s+day|veterans\s+day)\b)",
        r"\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?)\b",
    ];
    Regex::new(&format!("(?i){}", patterns.join("|"))).unwrap()
});
/// Street abbreviations whose period would otherwise end a sentence.
static ABBREVIATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy|N|S|E|W)\.").unwrap());
static SENTENCE_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[.!?;\n]+|:").unwrap());
/// The only openings that make a sentence about one stop.
const STOP_LEAD: [&str; 3] = [
    r"(?:there\s+(?:is|will\s+be)\s+)?no\s+(?:(?:route\s+[0-9a-z]+|bus|transit|shuttle)\s+)?(?:service|buses)(?:\s+(?:is\s+|will\s+be\s+)?available|(?:\s+will)?(?:\s+be)?\s+stop(?:s|ping)?)?",
    r"(?:(?:route\s+[0-9a-z]+|buses|the\s+bus)\s+)?(?:will\s+not|won['’]t|will\s+no\s+longer|do(?:es)?\s+not|(?:is|are)\s+not)(?:\s+be)?\s+(?:stop(?:ping)?|serv(?:e|ing|icing))",
    r"(?:(?:bus\s+)?service|buses)\s+(?:(?:is|are|will\s+be|has\s+been)\s+)?(?:temporarily\s+)?(?:suspended|cancell?ed|unavailable|not\s+available)",
];
const STOP_TAIL: &str = r"(?:\s+(?:today(?:\s+only)?|tonight|until\s+further\s+notice|(?:until|through|from|on|starting|beginning)\s+[0-9][0-9/ \-]*))?";
/// Sentences that may sit beside a stop restriction without widening it.
static STOP_COMPANION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:effective(?:\s+(?:immediately|today|from|until|through|to|further|notice|[0-9/–\-]+))*|(?:please\s+)?(?:use|board\s+at)\s+[^,&]{1,80}\s+(?:instead|stop)|(?:please\s+)?(?:use|board\s+at)\s+stop\s*#\s*[0-9]+)$").unwrap()
});

static SEPARATOR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s*,\s*(?:(?:and|&)\s+)?|\s*&\s*|\s+and\s+").unwrap());
static ROUTE_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9]{1,3}[a-z]{0,2}$").unwrap());
/// Words that cannot be part of a street name.
const NOT_STREET_WORDS: [&str; 16] = [
    "and", "or", "no", "not", "all", "any", "every", "route", "routes", "bus", "buses", "service",
    "also", "plus", "except", "but",
];
const END: &str = r"\s*[.!?,;:]*$";
/// The only whole service cells that scope a notice to routes.
static SINGLE_ROUTE_CELLS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    let street = r"(?:(?:north|south|east|west|[nsew]\.?)\s+)?(?:(?:mt|st|ft|dr)\.\s+)?(?P<street>(?:[\p{L}\p{M}\p{N}'’\-]+\s+){1,4})(?:ave|avenue|blvd|boulevard|st|street|dr|drive|rd|road|pl|place|ct|court|way|pkwy|parkway|lane|ln|cir|circle|terrace|hwy|highway)";
    [
        format!(r"(?i)^no\s+route\s+(.+?)\s+service{END}"),
        format!(r"(?i)^route\s+(.+?)\s+detour(?:\s+on\s+{street})?{END}"),
    ]
    .map(|pattern| Regex::new(&pattern).unwrap())
});
static ROUTE_LIST_CELLS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        format!(r"(?i)^no\s+service\s+on\s+routes\s+(.+?){END}"),
        format!(r"(?i)^routes\s+(.+?)\s+(?:detour|delayed){END}"),
    ]
    .map(|pattern| Regex::new(&pattern).unwrap())
});

/// True when the text states that service is lost.
pub fn states_service_loss(text: &str) -> bool {
    SERVICE_LOSS.is_match(text)
}

/// A page cut off in transit lacks its closing tag and must not read as complete.
pub fn is_closed_document(html: &str) -> bool {
    CLOSED_DOCUMENT.is_match(html)
}

fn unabbreviated(text: &str) -> String {
    ABBREVIATION.replace_all(text, "$1").into_owned()
}

/// Splits on sentence punctuation, keeping the colon inside a clock time.
fn sentences(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    for end in SENTENCE_END.find_iter(text) {
        let clock = end.as_str() == ":"
            && text[end.end()..].starts_with(|next: char| next.is_ascii_digit());
        if !clock {
            parts.push(&text[start..end.start()]);
            start = end.end();
        }
    }
    parts.push(&text[start..]);
    parts
}

/// True only when the notice says nothing beyond restrictions at "this stop", a
/// numbered stop or a declared stop name. `routes` is the published route cell.
pub fn is_stop_only_notice(lines: &[&str], stop_names: &[&str], routes: &str) -> bool {
    if WIDE.is_match(routes)
        || lines.iter().any(|line| WIDE.is_match(line))
        || states_service_loss(routes)
    {
        return false;
    }
    let mut names: Vec<String> = stop_names
        .iter()
        .map(|name| unabbreviated(name.trim()))
        .collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.len()));
    let names: String = names
        .iter()
        .map(|name| format!(r"|{}(?:\s+stop)?", regex::escape(name)))
        .collect();
    let stop_sentence = Regex::new(&format!(
        r"(?i)^(?:{})\s+at\s+(?:the\s+)?(?:this\s+(?:bus\s+)?(?:stop|location)|(?:bus\s+)?stop\s*#\s*[0-9]+{names}){STOP_TAIL}$",
        STOP_LEAD.join("|")
    ));
    // A pattern too large to compile leaves the notice systemwide.
    let Ok(stop_sentence) = stop_sentence else {
        return false;
    };
    let mut found = false;
    for line in lines {
        for sentence in sentences(&unabbreviated(line)) {
            let sentence = sentence.trim();
            if sentence.is_empty() {
                continue;
            }
            if stop_sentence.is_match(sentence) {
                found = true;
            } else if !STOP_COMPANION.is_match(sentence) || states_service_loss(sentence) {
                return false;
            }
        }
    }
    found
}

/// True when a label is shaped like a route number.
pub fn is_route_number(label: &str) -> bool {
    ROUTE_NUMBER.is_match(label)
}

/// The items of a route list joined by commas, "and" or "&".
pub fn route_list(list: &str) -> Vec<&str> {
    SEPARATOR.split(list).collect()
}

fn is_street(street: &str) -> bool {
    !states_service_loss(street)
        && street.split_whitespace().all(|word| {
            // A hyphen ends a word, so "all-day" is still wording.
            let first = word.split(['-', '\'', '’']).next().unwrap_or(word);
            let first = first.to_lowercase();
            !NOT_STREET_WORDS.contains(&first.as_str())
        })
}

/// Route labels of an allowlisted service cell; none for any other wording.
pub fn cell_route_labels(cell: &str, is_route: impl Fn(&str) -> bool) -> Vec<&str> {
    let text = cell.trim();
    let single = SINGLE_ROUTE_CELLS.iter().map(|pattern| (pattern, false));
    let listed = ROUTE_LIST_CELLS.iter().map(|pattern| (pattern, true));
    for (pattern, is_list) in single.chain(listed) {
        let Some(found) = pattern.captures(text) else {
            continue;
        };
        if found
            .name("street")
            .is_some_and(|street| !is_street(street.as_str()))
        {
            return Vec::new();
        }
        let label = found.get(1).map_or("", |m| m.as_str());
        let labels = if is_list {
            route_list(label)
        } else {
            vec![label]
        };
        return if labels.iter().all(|label| is_route(label)) {
            labels
        } else {
            Vec::new()
        };
    }
    Vec::new()
}
