//! Completeness and stop-scope checks for service page notices.
//! Twin of `serviceNoticeWording.ts`.
use regex::Regex;
use std::sync::LazyLock;

/// The category that marks a notice restricting stops while routes keep running.
pub const STOP_NOTICE_CATEGORY: &str = "Stop notice";

static CLOSED_DOCUMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)</html\s*>(?:\s|<!--.*?-->)*$").unwrap());
static STOP_WORDING: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
        r"(?i)\bstops?\b[^.!?;:\n]{0,160}?\b(?:closed|closures?|moved|moving|relocated|relocations?|suspended|unavailable|out of service|not (?:be )?(?:served|serviced|in service))\b",
        r"(?i)\b(?:closed|closure of|temporary|moved|relocated)\b[^.!?;:\n]{0,40}?\bstops?\b",
        r"(?i)\bno (?:bus )?service (?:at|to)\b[^.!?;:\n]{0,80}?\b(?:stops?|(?:this|these) locations?)\b",
        r"(?i)\b(?:will not|won't) (?:be )?(?:stop(?:ping)? at|serv(?:e|ing|icing))\b[^.!?;:\n]{0,80}",
    ]
    .map(|pattern| Regex::new(pattern).unwrap())
});
/// Street abbreviations whose period would otherwise end a sentence.
static ABBREVIATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Ave|Blvd|St|Dr|Rd|Mt|Pl|Ct|Pkwy)\.").unwrap());
static SENTENCE_BREAK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([.!?])\s+([A-Z])|;").unwrap());
/// A route said to keep running opens its own clause, punctuated or not.
static UNAFFECTED_ROUTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(routes?\s+[0-9]{1,3}[a-z]{0,2}\s+(?:will\s+)?(?:operates?|runs?)\s+(?:normally|as\s+(?:usual|normal|scheduled)))").unwrap()
});
/// Wording that reaches whole routes, even beside a stop restriction.
static ROUTE_WIDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:detour(?:s|ed|ing)?|re-?rout(?:e|es|ed|ing)|delay(?:s|ed)?|(?:all|any) (?:bus )?stops|routes? [0-9]{1,3}[a-z]{0,2} (?:service )?(?:is |are |will be |has been )?(?:suspended|cancell?ed))\b|(?:^|[.!?;,\n]\s*)(?:all )?(?:bus )?service (?:is |will be )?suspended\b").unwrap()
});
static OTHER_DISRUPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:closed|closures?|suspend(?:s|ed|ing)?|suspensions?|cancell?(?:s|ed|ing|ations?)|no (?:[a-z-]+ ){0,3}service|not (?:be )?(?:operate|operating|run|running))\b").unwrap()
});

/// A page cut off in transit lacks its closing tag and must not read as complete.
pub fn is_closed_document(html: &str) -> bool {
    CLOSED_DOCUMENT.is_match(html)
}

/// The sentences and unaffected-route asides of a one-line amendment.
pub fn amendment_clauses(text: &str) -> Vec<String> {
    let text = ABBREVIATION.replace_all(text, "$1");
    let text = UNAFFECTED_ROUTE.replace_all(&text, "\n$1");
    SENTENCE_BREAK
        .replace_all(&text, "$1\n$2")
        .split('\n')
        .map(str::to_owned)
        .collect()
}

/// True when every disruption the text states is a restriction on stops.
pub fn is_stop_only_notice(text: &str) -> bool {
    if ROUTE_WIDE.is_match(text) {
        return false;
    }
    let sentences = ABBREVIATION.replace_all(text, "$1");
    let mut rest = sentences.clone().into_owned();
    for pattern in STOP_WORDING.iter() {
        rest = pattern.replace_all(&rest, "\n").into_owned();
    }
    rest != sentences && !OTHER_DISRUPTION.is_match(&rest)
}
