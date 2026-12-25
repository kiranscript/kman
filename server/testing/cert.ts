import { execFileSync } from "node:child_process";
import path from "node:path";

// Makes a certificate that signs itself, for localhost and the loopback addresses, or for name.
export function selfSigned(dir: string, name = "localhost"): { cert_file: string; key_file: string } {
  const [key_file, cert_file] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
  const subject = ["-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name},IP:127.0.0.1,IP:::1`];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-keyout", key_file, "-out", cert_file, ...subject], { stdio: "ignore" });
  return { cert_file, key_file };
}
