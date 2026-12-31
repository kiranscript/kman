import type { Infer } from "./schema.ts";
import { GeoIP } from "./schemas.ts";
import type { Admin } from "./service.ts";

export { GeoIP };

export const loadedGeoIP = ({ options }: Admin): Infer<typeof GeoIP> => options.geoip?.() ?? { country: false, asn: false };
