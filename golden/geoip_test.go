package golden

import (
	"bytes"
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/maxmind/mmdbwriter"
	"github.com/maxmind/mmdbwriter/mmdbtype"

	"github.com/kiranscript/kman/internal/policy/geoip"
)

// geoLookup is what a database says of an address.
type geoLookup struct {
	Address string  `json:"address"`
	Want    geoInfo `json:"want"`
}

type geoInfo struct {
	Country string `json:"country"`
	ASN     uint32 `json:"asn"`
	ASOrg   text   `json:"as_org"`
}

// geoCase is one database, given to kman as its country database and its ASN
// database at once.
type geoCase struct {
	Name     string `json:"name"`
	Database text   `json:"database"`
	Refused  bool   `json:"refused"`
	// Lookups is null for a database that is refused.
	Lookups []geoLookup `json:"lookups"`
}

func geoips(t *testing.T) []section {
	dir := t.TempDir()
	ask := func(name string, database []byte, addresses ...string) geoCase {
		t.Helper()
		path := filepath.Join(dir, "case.mmdb")
		if err := os.WriteFile(path, database, 0o600); err != nil {
			t.Fatal(err)
		}
		c := geoCase{Name: name, Database: str(string(database))}
		db, err := geoip.Open(path, path)
		if err != nil {
			c.Refused = true
			return c
		}
		defer db.Close()
		for _, a := range addresses {
			info := db.Lookup(netip.MustParseAddr(a))
			c.Lookups = append(c.Lookups, geoLookup{a, geoInfo{info.Country, info.ASN, str(info.ASOrg)}})
		}
		return c
	}
	return []section{
		{"written", geoWritten(t, ask)},
		{"records", geoRecords(ask)},
		{"metadata", geoMetadata(ask)},
		{"trees", geoTrees(ask)},
	}
}

type geoAsk func(name string, database []byte, addresses ...string) geoCase

// geoWritten are databases in the shapes that MaxMind and DB-IP publish.
func geoWritten(t *testing.T, ask geoAsk) []any {
	named := func(code string) mmdbtype.Map {
		return mmdbtype.Map{"iso_code": mmdbtype.String(code), "geoname_id": mmdbtype.Uint32(6252001), "is_in_european_union": mmdbtype.Bool(true),
			"names": mmdbtype.Map{"en": mmdbtype.String("A country with quite a long name"), "ja": mmdbtype.String("国")}}
	}
	asn := func(n uint32, org string) mmdbtype.Map {
		return mmdbtype.Map{"autonomous_system_number": mmdbtype.Uint32(n), "autonomous_system_organization": mmdbtype.String(org)}
	}
	both := asn(64500, "Example Net")
	both["country"] = mmdbtype.Map{"iso_code": mmdbtype.String("FR")}
	city := mmdbtype.Map{"country": named("US"), "registered_country": named("GB"), "continent": mmdbtype.Map{"code": mmdbtype.String("NA")},
		"location":     mmdbtype.Map{"latitude": mmdbtype.Float64(37.75), "accuracy_radius": mmdbtype.Uint16(20)},
		"subdivisions": mmdbtype.Slice{mmdbtype.Map{"iso_code": mmdbtype.String("CA")}, mmdbtype.Map{"iso_code": mmdbtype.String("NV")}},
		"traits":       mmdbtype.Map{"score": mmdbtype.Float32(1.5), "delta": mmdbtype.Int32(-5), "big": mmdbtype.Uint64(1 << 60), "raw": mmdbtype.Bytes{1, 2, 3}}}
	v4 := []struct {
		network string
		record  mmdbtype.Map
	}{
		{"203.0.113.0/24", city},
		{"203.0.113.128/25", mmdbtype.Map{"country": named("de")}},
		{"198.51.100.7/32", asn(4294967295, strings.Repeat("A long organisation. ", 20))},
		{"192.0.2.0/24", both},
		{"100.64.0.0/10", mmdbtype.Map{"continent": mmdbtype.Map{"code": mmdbtype.String("EU")}}},
		{"0.0.0.0/8", mmdbtype.Map{"country": named("ZZ")}},
	}
	v6 := append(v4[:len(v4):len(v4)], []struct {
		network string
		record  mmdbtype.Map
	}{
		{"2001:db8::/32", mmdbtype.Map{"country": named("JP")}},
		{"2001:db8:1:2::/64", both},
		{"fe80::/10", asn(1, "Größe")},
	}...)
	addresses := []string{
		"203.0.113.9", "203.0.113.127", "203.0.113.128", "203.0.113.255", "203.0.112.255", "198.51.100.6", "198.51.100.7", "192.0.2.1", "100.127.255.255", "0.0.0.0", "0.1.2.3",
		"255.255.255.255", "::ffff:203.0.113.9", "::203.0.113.9", "2001:db8::1", "2001:db8:1:2::1", "2001:db8:1:3::1", "2001:db9::", "fe80::1%eth0", "::", "::1", "ffff::",
	}
	var out []any
	for _, size := range []int{24, 28, 32} {
		for _, version := range []int{4, 6} {
			w, err := mmdbwriter.New(mmdbwriter.Options{DatabaseType: "Test", RecordSize: size, IPVersion: version, BuildEpoch: 1, IncludeReservedNetworks: true, DisableIPv4Aliasing: true,
				Description: map[string]string{"en": "kman test database"}, Languages: []string{"en", "ja"}})
			if err != nil {
				t.Fatal(err)
			}
			ranges := v6
			if version == 4 {
				ranges = v4
			}
			for _, r := range ranges {
				_, network, err := net.ParseCIDR(r.network)
				if err != nil {
					t.Fatal(err)
				}
				if err := w.Insert(network, r.record); err != nil {
					t.Fatal(err)
				}
			}
			var buf bytes.Buffer
			if _, err := w.WriteTo(&buf); err != nil {
				t.Fatal(err)
			}
			out = append(out, ask(map[int]string{4: "IPv4", 6: "IPv6"}[version]+" with records of "+map[int]string{24: "24", 28: "28", 32: "32"}[size]+" bits", buf.Bytes(), addresses...))
		}
	}
	return out
}

// The data format, written by hand, so that it can be wrong.

func mmControl(kind, size int) string {
	var extra, more []byte
	low := size
	if size >= 65821 {
		low, more = 31, []byte{byte((size - 65821) >> 16), byte((size - 65821) >> 8), byte(size - 65821)}
	} else if size >= 285 {
		low, more = 30, []byte{byte((size - 285) >> 8), byte(size - 285)}
	} else if size >= 29 {
		low, more = 29, []byte{byte(size - 29)}
	}
	first := kind << 5
	if kind > 7 {
		first, extra = 0, []byte{byte(kind - 7)}
	}
	return string(append(append([]byte{byte(first | low)}, extra...), more...))
}

const (
	mmPointer, mmString, mmFloat64, mmBytes, mmUint16, mmUint32, mmMap   = 1, 2, 3, 4, 5, 6, 7
	mmInt32, mmUint64, mmUint128, mmArray, _, mmEnd, mmBool, mmF32 = 8, 9, 10, 11, 12, 13, 14, 15
)

func mmText(s string) string { return mmControl(mmString, len(s)) + s }

func mmUint(kind int, v uint64) string {
	b := binary.BigEndian.AppendUint64(nil, v)
	b = bytes.TrimLeft(b, "\x00")
	return mmControl(kind, len(b)) + string(b)
}

// mmFields is a map of these names and values, by turns. A name starts with a
// control byte of its own when it is not a plain one.
func mmFields(parts ...string) string {
	return mmControl(mmMap, len(parts)/2) + strings.Join(parts, "")
}

func mmPoint(to int) string { return string([]byte{mmPointer<<5 | byte(to>>8), byte(to)}) }

func mmMeta(changes ...string) string {
	fields := map[string]string{
		"node_count": mmUint(mmUint32, 1), "record_size": mmUint(mmUint16, 24), "ip_version": mmUint(mmUint16, 6), "database_type": mmText("Test"),
		"binary_format_major_version": mmUint(mmUint16, 2), "binary_format_minor_version": mmUint(mmUint16, 0), "build_epoch": mmUint(mmUint64, 1),
		"languages": mmControl(mmArray, 1) + mmText("en"), "description": mmFields(mmText("en"), mmText("A test")),
	}
	names := []string{"node_count", "record_size", "ip_version", "database_type", "binary_format_major_version", "binary_format_minor_version", "build_epoch", "languages", "description"}
	for i := 0; i < len(changes); i += 2 {
		fields[changes[i]] = changes[i+1]
	}
	var parts []string
	for _, n := range names {
		if fields[n] != "" {
			parts = append(parts, mmText(n), fields[n])
		}
	}
	return mmFields(parts...)
}

const mmMarker = "\xab\xcd\xefMaxMind.com"

// mmTree is one node of 24-bit records.
func mmTree(left, right int) string {
	return string([]byte{byte(left >> 16), byte(left >> 8), byte(left), byte(right >> 16), byte(right >> 8), byte(right)})
}

// mmFile is a database whose one node sends every address to the start of data.
func mmFile(data string) []byte {
	return []byte(mmTree(17, 17) + strings.Repeat("\x00", 16) + data + mmMarker + mmMeta())
}

func geoRecords(ask geoAsk) []any {
	country := mmText("country")
	number, org := mmText("autonomous_system_number"), mmText("autonomous_system_organization")
	iso := func(value string) string { return mmFields(mmText("iso_code"), value) }
	us := iso(mmText("us"))
	deep := func(n int, kind int) string {
		one := mmControl(kind, 1)
		if kind == mmMap {
			one += mmText("a")
		}
		return strings.Repeat(one, n) + mmUint(mmUint16, 1)
	}
	var out []any
	for _, c := range []struct{ name, data string }{
		{"a country", mmFields(country, us)},
		{"an ASN and its organisation", mmFields(number, mmUint(mmUint32, 64500), org, mmText("Example Net"))},
		{"an empty record", mmFields()},
		{"a record that is a text", mmText("US")},
		{"a record that is a list", mmControl(mmArray, 1) + us},
		{"a record that is a pointer to a map", mmPoint(2) + mmFields(country, us)},
		{"a record that points to itself", mmPoint(0)},
		{"a record that points to a pointer", mmPoint(2) + mmPoint(4) + mmFields(country, us)},
		{"a record that points past the data", mmPoint(2000)},
		{"a country that is a text", mmFields(country, mmText("US"))},
		{"a code that is a number", mmFields(country, iso(mmUint(mmUint16, 1)), number, mmUint(mmUint32, 5))},
		{"a code that is bytes", mmFields(country, iso(mmControl(mmBytes, 2)+"US"))},
		{"a code that is empty", mmFields(country, iso(mmText("")))},
		{"a code of three letters", mmFields(country, iso(mmText("usa")))},
		{"a code that is not ASCII", mmFields(country, iso(mmText("é")))},
		{"an organisation that is not UTF-8", mmFields(org, mmText("a\xffb"))},
		{"a number too long", mmFields(country, us, number, mmControl(mmUint32, 5)+"\x00\x00\x00\x00\x01")},
		{"a number of 16 bits", mmFields(number, mmUint(mmUint16, 65535))},
		{"a number of 16 bits too long", mmFields(number, mmControl(mmUint16, 3)+"\x00\x00\x01")},
		{"a number of 64 bits that fits", mmFields(number, mmControl(mmUint64, 8)+"\x00\x00\x00\x00\xff\xff\xff\xff")},
		{"a number of 64 bits that doesn't fit", mmFields(country, us, number, mmUint(mmUint64, 1<<32))},
		{"a number of 128 bits", mmFields(country, us, number, mmUint(mmUint128, 5))},
		{"a signed number", mmFields(number, mmUint(mmInt32, 7))},
		{"a negative number", mmFields(country, us, number, mmControl(mmInt32, 4)+"\xff\xff\xff\xff")},
		{"a number that is a text", mmFields(country, us, number, mmText("5"))},
		{"a number that is a float", mmFields(country, us, number, mmControl(mmFloat64, 8)+"\x40\x14\x00\x00\x00\x00\x00\x00")},
		{"no number, in no bytes", mmFields(number, mmControl(mmUint32, 0))},
		{"the country twice", mmFields(country, us, country, iso(mmText("DE")))},
		{"the country twice, once with no code", mmFields(country, us, country, mmFields())},
		{"the number twice, once wrong", mmFields(number, mmUint(mmUint32, 5), number, mmText("x"))},
		{"names in capitals", mmFields(mmText("Country"), us, mmText("COUNTRY"), us)},
		{"a name that is a pointer", mmFields(mmPoint(16), us) + country},
		{"a value that is a pointer", mmFields(country, mmPoint(11)) + us},
		{"a name that points to a pointer", mmFields(mmPoint(16), us) + mmPoint(18) + country},
		{"a name that is a number", mmFields(mmUint(mmUint16, 1), us, country, us)},
		{"fields of every type to pass over", mmFields(
			mmText("a"), mmText(strings.Repeat("x", 29)), mmText("b"), mmText(strings.Repeat("x", 285)), mmText("c"), mmControl(mmFloat64, 8)+"12345678", mmText("d"), mmControl(mmBytes, 3)+"abc",
			mmText("e"), mmUint(mmUint16, 1), mmText("f"), mmUint(mmUint32, 1), mmText("g"), mmUint(mmInt32, 1), mmText("h"), mmUint(mmUint64, 1), mmText("i"), mmUint(mmUint128, 1),
			mmText("j"), mmControl(mmArray, 2)+mmText("p")+mmFields(mmText("q"), mmText("r")), mmText("k"), mmControl(mmBool, 1), mmText("l"), mmControl(mmF32, 4)+"1234",
			mmText("m"), mmPoint(0), mmText("n"), mmControl(mmMap, 0), country, us)},
		{"a field that points to itself, passed over", mmFields(mmText("a"), mmPoint(3), country, us)},
		{"an unknown type in a list to pass over", mmFields(mmText("a"), mmControl(mmArray, 1)+mmControl(mmEnd, 0), country, us)},
		{"a map in a list to pass over, in the form of the later types", mmFields(mmText("a"), mmControl(mmArray, 1)+"\x00\x00", country, us)},
		{"lists 600 deep to pass over", mmFields(mmText("a"), deep(600, mmArray), country, us)},
		{"maps 600 deep to pass over", mmFields(mmText("a"), deep(600, mmMap), country, us)},
		{"a list longer than the data", mmFields(country, us, mmText("a"), mmControl(mmArray, 16_000_000))},
		{"a map longer than the data", mmControl(mmMap, 16_000_000) + country + us},
		{"a text longer than the data", mmFields(country, us, mmText("a"), mmControl(mmString, 65_000)+"x")},
		{"a country cut short", mmFields(country, us)[:14]},
		{"a control byte cut short", mmFields(country)[:9] + "\x5f"},
		{"no data", ""},
		{"an error after the country", mmFields(country, us, mmText("a"), mmControl(mmString, 200))},
	} {
		out = append(out, ask(c.name, mmFile(c.data), "203.0.113.9", "2001:db8::1"))
	}
	return out
}

func geoMetadata(ask geoAsk) []any {
	tree := mmTree(17, 17) + strings.Repeat("\x00", 16) + mmFields(mmText("country"), mmFields(mmText("iso_code"), mmText("US")))
	var out []any
	add := func(name, file string) { out = append(out, ask(name, []byte(file), "203.0.113.9", "2001:db8::1")) }
	for _, c := range []struct{ name, metadata string }{
		{"as it should be", mmMeta()},
		{"nothing after the marker", ""},
		{"a text", mmText("node_count")},
		{"an empty map", mmFields()},
		{"a pointer to the map", mmPoint(2) + mmMeta()},
		{"format 1", mmMeta("binary_format_major_version", mmUint(mmUint16, 1))},
		{"format 3", mmMeta("binary_format_major_version", mmUint(mmUint16, 3))},
		{"no format", mmMeta("binary_format_major_version", "")},
		{"a later minor format", mmMeta("binary_format_minor_version", mmUint(mmUint16, 9))},
		{"IP version 5", mmMeta("ip_version", mmUint(mmUint16, 5))},
		{"IP version 4", mmMeta("ip_version", mmUint(mmUint16, 4))},
		{"records of 26 bits", mmMeta("record_size", mmUint(mmUint16, 26))},
		{"records of 0 bits", mmMeta("record_size", mmUint(mmUint16, 0))},
		{"records of 32 bits in a file for 24", mmMeta("record_size", mmUint(mmUint16, 32))},
		{"a size that is a text", mmMeta("record_size", mmText("24"))},
		{"no nodes", mmMeta("node_count", mmUint(mmUint32, 0))},
		{"two nodes", mmMeta("node_count", mmUint(mmUint32, 2))},
		{"more nodes than the file holds", mmMeta("node_count", mmUint(mmUint32, 1<<20))},
		{"as many nodes as there can be", mmMeta("node_count", mmUint(mmUint64, 1<<64-1))},
		{"a node count of 128 bits", mmMeta("node_count", mmUint(mmUint128, 1))},
		{"a node count that is signed", mmMeta("node_count", mmUint(mmInt32, 1))},
		{"a node count below zero", mmMeta("node_count", mmControl(mmInt32, 4)+"\xff\xff\xff\xff")},
		{"no description, languages or type", mmMeta("description", "", "languages", "", "database_type", "")},
		{"a description that is a text", mmMeta("description", mmText("A test"))},
		{"a description of numbers", mmMeta("description", mmFields(mmText("en"), mmUint(mmUint16, 1)))},
		{"languages that are numbers", mmMeta("languages", mmControl(mmArray, 1)+mmUint(mmUint16, 1))},
		{"a type that is a number", mmMeta("database_type", mmUint(mmUint16, 1))},
		{"a name twice", mmFields(mmText("a"), mmText("b"), mmText("a"), mmText("b")) + mmMeta()},
		{"a node count twice", mmControl(mmMap, 10) + mmText("node_count") + mmUint(mmUint32, 1) + mmMeta()[1:]},
		{"a language twice in the description", mmMeta("description", mmFields(mmText("en"), mmText("a"), mmText("en"), mmText("b")))},
		{"more after it", mmMeta() + "more"},
		{"cut short", mmMeta()[:60]},
	} {
		add(c.name, tree+mmMarker+c.metadata)
	}
	add("a marker in the data, and the last one counts", tree+mmMarker+tree[len(tree)-8:]+mmMarker+mmMeta())
	add("only a marker and metadata", mmMarker+mmMeta())
	add("no marker", tree+mmMeta())
	add("a text file", "this is not a database")
	add("an empty file", "")
	return out
}

func geoTrees(ask geoAsk) []any {
	data := strings.Repeat("\x00", 16) + mmFields(mmText("country"), mmFields(mmText("iso_code"), mmText("US")))
	var out []any
	add := func(name, tree, metadata string) {
		out = append(out, ask(name, []byte(tree+data+mmMarker+metadata), "0.0.0.0", "203.0.113.9", "2001:db8::1", "ffff::"))
	}
	four := mmMeta("ip_version", mmUint(mmUint16, 4))
	add("a node that leads to itself", mmTree(0, 0), mmMeta())
	add("a node that leads to itself, IPv4", mmTree(0, 0), four)
	add("half of the addresses", mmTree(1, 17), mmMeta())
	add("half of the addresses, IPv4", mmTree(1, 17), four)
	add("a record between the tree and the data", mmTree(2, 16), mmMeta())
	add("a record past the data", mmTree(17+30, 0xffffff), mmMeta())
	add("a record that is not the start of a value", mmTree(18, 19), mmMeta())
	add("two nodes that lead to each other", mmTree(1, 1)+mmTree(0, 0), mmMeta("node_count", mmUint(mmUint32, 2)))
	return out
}
