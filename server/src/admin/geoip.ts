import { boolean, object, type Infer } from "./schema.ts";
import type { Admin } from "./service.ts";

// Which GeoIP databases kman has loaded. Without one a request's country or network operator is not known, which the tables
// of where requests came from say, instead of leaving a blank unexplained.
export const GeoIP = object("GeoIP", {
  country: boolean.doc("A country database is loaded: requests are given a country."),
  asn: boolean.doc("An ASN database is loaded: requests are given an autonomous system number and its organisation."),
});

export const loadedGeoIP = ({ options }: Admin): Infer<typeof GeoIP> => options.geoip?.() ?? { country: false, asn: false };
