package golden

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/events"
)

func clients(t *testing.T) []section {
	const vkey = "kmn_01HZXKJ3Q8EXAMPLEKEYID_7k2Qm9wXr4TnB8sVd1LpC6aYfH3uGeZ0j5oIc"
	type clientCase struct {
		Name      string `json:"name"`
		UserAgent text   `json:"user_agent"`
		Want      string `json:"want"`
		// Recorded says IsClient takes Want: that it is a product, which a known
		// source may name.
		Recorded bool `json:"is_client"`
	}
	type isCase struct {
		Text text `json:"text"`
		Want bool `json:"want"`
	}
	var cases []any
	add := func(name string, ua text) {
		got := events.ClientOf(ua.s)
		cases = append(cases, clientCase{name, ua, got, events.IsClient(got)})
	}
	for _, c := range []struct{ name, ua string }{
		{"openai python", "OpenAI/Python 3.71.0"},
		{"anthropic python", "Anthropic/Python 2.21.0"},
		{"openai js", "OpenAI/JS 7.76.0"},
		{"anthropic js", "Anthropic/JS 1.21.0"},
		{"openai python, an older major", "OpenAI/Python 1.51.0"},
		{"anthropic js before 1.0", "Anthropic/JS 0.27.3"},
		{"curl", "curl/8.5.0"},
		{"curl, a bare major", "curl/8"},
		{"requests", "python-requests/2.31.0"},
		{"go", "Go-http-client/1.1"},
		{"go, http2", "Go-http-client/2.0"},
		{"okhttp", "okhttp/4.12.0"},
		{"node's own fetch", "node"},
		{"deno", "Deno/1.40.2"},
		{"a browser", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"},
		{"a short comment", "Mozilla/5.0 (X11)"},
		{"postman", "PostmanRuntime/7.36.0"},
		{"a java client", "Apache-HttpClient/4.5.14 (Java/17.0.9)"},
		{"a library on a runtime: the first product wins", "Python/3.11 aiohttp/3.9.1"},
		{"a date version is not a major", "insomnia/20240101"},
		{"a date-like version, four digits", "Insomnia/2023.5.8"},
		{"a product with a prerelease", "my-app/2.0.0-rc.1+build.7"},
		{"a leading v on the version", "my-app/v3.1"},
		{"an app", "my_app-worker/1.0.3"},
		{"no version", "MyApp"},
		{"a version in words", "MyApp/latest"},
		{"a name and a version, no slash", "Faraday v2.7.4"},
		{"leading space", "  curl/8.5.0"},
		{"upper case becomes lower case", "CURL/8.5.0"},
		{"a trailing comment is dropped", "my-app/1.2 (build 77; contact ops@example.com)"},
		{"a second product is dropped", "my-app/1.2 other/3"},
		{"a bare slash", "my-app/"},
		{"a digit in a name", "urllib3/2.0.7"},
		{"a short number in a name", "aws-sdk-go-v2/1.24.0"},
		{"three digits in a name", "win386-tool/1"},
		{"four digits in a name", "win3860-tool/1"},
		{"a product with two runs of digits", "x86_64-linux-gnu/1"},
		{"empty", ""},
		{"only space", "   \t "},
		{"only a comment", "(compatible; MSIE 9.0)"},
		{"starts with a digit", "123/4"},
		{"starts with a symbol", "-curl/8"},
		{"starts with an underscore", "_curl/8"},
		{"a control character first", "\x01curl/8"},
		{"non-ASCII", "café/1"},
		{"non-ASCII first", "ünïcode/1"},

		{"a key alone", vkey},
		{"a key as a product", "kmn_abc123/1"},
		{"a short key as a product", "kmn_abc"},
		{"a child key", "ek_kmn_" + "abc123def"},
		{"a short child key", "ek_kmn_abc"},
		{"a key after a product", "my-app/1.0 " + vkey},
		{"a short key after a product", "my-app/1 kmn_zzz"},
		{"a key as the version", "my-app/" + vkey},
		{"a key in a comment", "my-app/1.0 (key=" + vkey + ")"},
		{"a key at the end of a name", "my-app-" + vkey + "/1"},
		{"a key in upper case", strings.ToUpper(vkey)},
		{"a key after a slash and a space", "Vendor/Tool " + vkey},
		{"a provider key as a product", "sk-proj-" + "abcdEFGH1234ijklMNOP5678qrstUVWX"},
		{"an Anthropic key as a product", "sk-ant-" + "api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"},
		{"an Anthropic key of one letter", "sk-ant-" + "api03-xxxxxxxxxxxxxxxxxxxxxx"},
		{"a long hex token", strings.Repeat("0123456789abcdef", 2)},
		{"an email", "alice@example.com"},
		{"a short email", "a@b"},
		{"an email after a product", "my-app/1.0 alice@example.com"},
		{"a hostname", "api.internal.example.com"},
		{"a hostname with a version", "api.internal.example.com/3"},
		{"an IPv4 address", "203.0.113.7"},
		{"an IPv4 address after a product", "my-app/1.0 203.0.113.7"},
		{"an IPv6 address", "2001:db8::1"},
		{"a url", "https://example.com/hook?token=abc"},
		{"a host and port", "my-host:8080/1"},
		{"a path", "/usr/bin/my-app"},
		{"a user and a host", "alice@laptop"},
		{"a name followed by a colon", "user:password"},
		{"a host label with an address in it", "ip-10-0-3-7"},
		{"a host label with a version", "ip-10-0-3-7/1"},
		{"a host label after a product", "my-app/1.0 ip-10-0-3-7"},
		{"a numbered host", "node-0042/2"},
		{"a short token", "a1b2c3d4"},
		{"a short token with a version", "x9k2/1"},
		{"an EC2 host name", "ip-172-31-5-9"},
		{"a token in a name and an SDK's word together", "qzxhtrblmwpnvks7/Abcdefghijklmnop 1"},

		{"a null after the version", "curl/8\x00.5"},
		{"a newline after the version", "curl/8\r\nX-Injected: 1"},
		{"a null in the name", "cu\x00rl/8"},
		{"a null alone", "\x00"},
		{"a newline after the name", "curl\nX-Injected: 1"},
		{"an escape sequence", "curl/8\x1b[31m"},
		{"a delete character", "curl/8\x7f"},
		{"a tab then a product", "\tcurl/8"},
		{"invalid UTF-8", "\xff\xfe\xfd"},
		{"one byte of invalid UTF-8", "\xff"},
		{"invalid UTF-8 after the product", "curl/8\xff\xfe"},
		{"invalid UTF-8 in the name", "cu\xffrl/8"},
		{"a right-to-left override", "curl\u202e/8"},
		{"a zero-width space in the name", "cu\u200brl/8"},
		{"a bell", "\a"},

		{"a slash", "/"}, {"slashes", "///"}, {"a slash after a letter", "a/"}, {"a slash and a space", "a/ 1"}, {"words", "a b c"},
		{"a comma after the name", "curl,wget/2"}, {"a semicolon after the name", "curl;x"}, {"a comment straight after the name", "curl(8)"},
		{"a version of four digits", "app/9999"}, {"a version of five digits", "app/99999"}, {"a version with a leading zero", "app/08"},
		{"an SDK's word of 16 letters", "Vendor/Abcdefghijklmnop 1.2"}, {"an SDK's word of 17 letters", "Vendor/Abcdefghijklmnopq 1.2"},
		{"an SDK's word and two spaces", "Vendor/Tool  1.2"}, {"an SDK's word and a long version", "Vendor/Tool 20240101"}, {"an SDK's word with a digit", "Vendor/Tool2 1.2"},
		{"19 characters with a digit", "abcdefghijklmnopqr1/2"}, {"20 characters with a digit", "abcdefghijklmnopqrs1/2"},
	} {
		add(c.name, str(c.ua))
	}
	add("a very long name is cut to 32 characters", rep("a", 200))
	add("a first word that fills the window read is no product", rep("a", 1000))
	add("a long word of another letter", rep("x", 500))
	add("nor is one that fills it before an email's @", cat(rep("a", 256), "@example.com"))
	add("a short one of those", cat(rep("a", 256), "@x"))
	add("a long name with a version keeps both inside 32", cat(rep("a", 100), "/12.3"))
	add("a name just under the limit", cat(rep("a", 18), "/1"))
	add("a long name of another letter", cat(rep("b", 40), "/1"))
	add("a name of exactly the window", rep("a", 256))
	add("a name one short of the window, then more", cat(rep("a", 255), "/1.2"))
	add("a long name and an SDK's word", cat(rep("a", 25), "/Python 12.0"))
	add("a huge version is no version", cat("my-app/", rep("9", 5000)))
	add("nor is one cut off by the end of the window", cat(rep(" ", 250), "app/0412555"))
	add("a version that ends just inside the window", cat(rep(" ", 250), "app/8.0"))
	add("an SDK's version cut off by the end of the window", cat(rep(" ", 245), "Ab/Python 1234"))
	add("a long run of spaces first", cat(rep(" ", 100000), "curl/8"))
	add("spaces to the end of the window", rep(" ", 256))
	add("spaces past the end of the window", rep(" ", 257))
	add("a very long run of product-like noise", rep("a-", 100000))
	add("product-like noise inside the window", cat(rep("a-", 100), "/1"))
	add("a long name that holds digits is not a product", rep("a1", 20))

	var is []any
	for _, s := range []string{"curl/8", "openai-python/3", "node", "none", "unknown", "", "CURL/8", "curl/8.5", "curl/", "curl/99999", "a b", "node-0042/2", " curl/8", "kmn_abc"} {
		is = append(is, isCase{str(s), events.IsClient(s)})
	}
	return []section{{"clients", cases}, {"is_client", is}}
}
