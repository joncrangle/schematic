import newYork from "./us/ny/interchanges.jsonc";
import manitoba from "./ca/mb/interchanges.jsonc";
import "../types/jsonc.d.ts";
import newBrunswick from "./ca/nb/interchanges.jsonc";
import alberta from "./ca/ab/interchanges.jsonc";
import britishColumbia from "./ca/bc/interchanges.jsonc";
import novaScotia from "./ca/ns/interchanges.jsonc";
import national from "./ca/nat/interchanges.jsonc";
import quebec from "./ca/qc/interchanges.jsonc";
import ontario from "./ca/on/interchanges.jsonc";
import unitedStatesNational from "./us/nat/interchanges.jsonc";
import washington from "./us/wa/interchanges.jsonc";
import california from "./us/ca/interchanges.jsonc";
import wisconsin from "./us/wi/interchanges.jsonc";
import illinois from "./us/il/interchanges.jsonc";
import indiana from "./us/in/interchanges.jsonc";
import florida from "./us/fl/interchanges.jsonc";
import iowa from "./us/ia/interchanges.jsonc";
import oregon from "./us/or/interchanges.jsonc";
import maine from "./us/me/interchanges.jsonc";
import kansas from "./us/ks/interchanges.jsonc";
import ohio from "./us/oh/interchanges.jsonc";
import virginia from "./us/va/interchanges.jsonc";
import maryland from "./us/md/interchanges.jsonc";
import districtOfColumbia from "./us/dc/interchanges.jsonc";
import massachusetts from "./us/ma/interchanges.jsonc";
import arkansas from "./us/ar/interchanges.jsonc";
import alaska from "./us/ak/interchanges.jsonc";
import colorado from "./us/co/interchanges.jsonc";
import connecticut from "./us/ct/interchanges.jsonc";
import delaware from "./us/de/interchanges.jsonc";
import minnesota from "./us/mn/interchanges.jsonc";
import northCarolina from "./us/nc/interchanges.jsonc";
import georgia from "./us/ga/interchanges.jsonc";
import rhodeIsland from "./us/ri/interchanges.jsonc";
import wyoming from "./us/wy/interchanges.jsonc";
import montana from "./us/mt/interchanges.jsonc";
import newJersey from "./us/nj/interchanges.jsonc";
import newHampshire from "./us/nh/interchanges.jsonc";
import newMexico from "./us/nm/interchanges.jsonc";
import northDakota from "./us/nd/interchanges.jsonc";
import texas from "./us/tx/interchanges.jsonc";
import tennessee from "./us/tn/interchanges.jsonc";
import pennsylvania from "./us/pa/interchanges.jsonc";
import vermont from "./us/vt/interchanges.jsonc";
import missouri from "./us/mo/interchanges.jsonc";
import arizona from "./us/az/interchanges.jsonc";
import nevada from "./us/nv/interchanges.jsonc";
import southCarolina from "./us/sc/interchanges.jsonc";
import westVirginia from "./us/wv/interchanges.jsonc";
import oklahoma from "./us/ok/interchanges.jsonc";

/** Explicit generated artifacts only. Regions without hubs need no entry. */
export const interchangeCatalog: readonly {
  readonly regionPath: string;
  readonly hubs: unknown;
}[] = [
  { regionPath: "ca/on", hubs: ontario },
  { regionPath: "ca/qc", hubs: quebec },
  { regionPath: "ca/bc", hubs: britishColumbia },
  { regionPath: "ca/nat", hubs: national },
  { regionPath: "ca/ns", hubs: novaScotia },
  { regionPath: "ca/ab", hubs: alberta },
  { regionPath: "ca/nb", hubs: newBrunswick },
  { regionPath: "ca/mb", hubs: manitoba },
  { regionPath: "us/nat", hubs: unitedStatesNational },
  { regionPath: "us/wa", hubs: washington },
  { regionPath: "us/ny", hubs: newYork },
  { regionPath: "us/ca", hubs: california },
  { regionPath: "us/wi", hubs: wisconsin },
  { regionPath: "us/il", hubs: illinois },
  { regionPath: "us/in", hubs: indiana },
  { regionPath: "us/fl", hubs: florida },
  { regionPath: "us/ia", hubs: iowa },
  { regionPath: "us/or", hubs: oregon },
  { regionPath: "us/me", hubs: maine },
  { regionPath: "us/ks", hubs: kansas },
  { regionPath: "us/oh", hubs: ohio },
  { regionPath: "us/va", hubs: virginia },
  { regionPath: "us/md", hubs: maryland },
  { regionPath: "us/dc", hubs: districtOfColumbia },
  { regionPath: "us/ma", hubs: massachusetts },
  { regionPath: "us/ar", hubs: arkansas },
  { regionPath: "us/ak", hubs: alaska },
  { regionPath: "us/pa", hubs: pennsylvania },
  { regionPath: "us/co", hubs: colorado },
  { regionPath: "us/az", hubs: arizona },
  { regionPath: "us/nv", hubs: nevada },
  { regionPath: "us/ct", hubs: connecticut },
  { regionPath: "us/de", hubs: delaware },
  { regionPath: "us/mn", hubs: minnesota },
  { regionPath: "us/nc", hubs: northCarolina },
  { regionPath: "us/ga", hubs: georgia },
  { regionPath: "us/mt", hubs: montana },
  { regionPath: "us/nj", hubs: newJersey },
  { regionPath: "us/nh", hubs: newHampshire },
  { regionPath: "us/nm", hubs: newMexico },
  { regionPath: "us/ri", hubs: rhodeIsland },
  { regionPath: "us/wy", hubs: wyoming },
  { regionPath: "us/nd", hubs: northDakota },
  { regionPath: "us/tx", hubs: texas },
  { regionPath: "us/mo", hubs: missouri },
  { regionPath: "us/sc", hubs: southCarolina },
  { regionPath: "us/tn", hubs: tennessee },
  { regionPath: "us/vt", hubs: vermont },
  { regionPath: "us/wv", hubs: westVirginia },
  { regionPath: "us/ok", hubs: oklahoma },
];
