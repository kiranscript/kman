package dashboard

// An iconName picks one of the dashboard's own line icons, drawn on a 16 by 16
// grid. An icon only repeats what text beside it says, so it is hidden from
// screen readers.
type iconName string

const (
	iconAttention iconName = "attention"
	iconKey       iconName = "key"
	iconUpstream  iconName = "upstream"
	iconFeed      iconName = "feed"
	iconAudit     iconName = "audit"
	iconCritical  iconName = "critical"
	iconHigh      iconName = "high"
	iconMedium    iconName = "medium"
	iconLow       iconName = "low"
	iconCheck     iconName = "check"
	iconCheckRing iconName = "check-ring"
	iconRing      iconName = "ring"
	iconDot       iconName = "dot"
	iconHalf      iconName = "half"
	iconBlocked   iconName = "blocked"
	iconClock     iconName = "clock"
	iconPause     iconName = "pause"
	iconCross     iconName = "cross"
	iconLock      iconName = "lock"
	iconShield    iconName = "shield"
	iconUndo      iconName = "undo"
	iconBolt      iconName = "bolt"
	iconBird      iconName = "bird"
	iconCopy      iconName = "copy"
	iconKeyboard  iconName = "keyboard"
	iconSignOut   iconName = "sign-out"
	iconOffline   iconName = "offline"
	iconArrowUp   iconName = "arrow-up"
)

var iconPaths = map[iconName]string{
	iconAttention: "M3.5 11.5h9l-1.2-1.7V7a3.3 3.3 0 0 0-6.6 0v2.8zM6.6 13.6a1.5 1.5 0 0 0 2.8 0",
	iconKey:       "M9.8 2.4a3.8 3.8 0 1 1-2.6 6.5L6 10.1H4.6v1.6H3v1.8H1.8v-2.3l4-4A3.8 3.8 0 0 1 9.8 2.4zM10.8 5.2h.01",
	iconUpstream:  "M2.5 3h11v4h-11zM2.5 9h11v4h-11zM5 5h.01M5 11h.01",
	iconFeed:      "M1.5 8.5h3L6.5 3l3 10 2-4.5h3",
	iconAudit:     "M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01",
	iconCritical:  "M5.4 1.8h5.2l3.6 3.6v5.2l-3.6 3.6H5.4l-3.6-3.6V5.4zM8 5v3.5M8 11h.01",
	iconHigh:      "M8 2.2 14.6 13.5H1.4zM8 6.5v3M8 11.6h.01",
	iconMedium:    "M8 1.6 14.4 8 8 14.4 1.6 8zM8 5v3.5M8 10.8h.01",
	iconLow:       "M8 1.8a6.2 6.2 0 1 1 0 12.4A6.2 6.2 0 0 1 8 1.8zM8 7.5v3.5M8 5h.01",
	iconCheck:     "M3 8.4 6.4 11.8 13 4.6",
	iconCheckRing: "M8 1.8a6.2 6.2 0 1 1 0 12.4A6.2 6.2 0 0 1 8 1.8zM5.2 8.2l2 2 3.6-4",
	iconRing:      "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z",
	iconDot:       "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM8 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4z",
	iconHalf:      "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM8 2.5v11M10.5 4v8",
	iconBlocked:   "M8 1.8a6.2 6.2 0 1 1 0 12.4A6.2 6.2 0 0 1 8 1.8zM3.7 3.7l8.6 8.6",
	iconClock:     "M8 1.8a6.2 6.2 0 1 1 0 12.4A6.2 6.2 0 0 1 8 1.8zM8 4.5V8l2.5 1.5",
	iconPause:     "M5.5 3.5v9M10.5 3.5v9",
	iconCross:     "M4 4l8 8M12 4l-8 8",
	iconLock:      "M3.5 7.5h9v6h-9zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5",
	iconShield:    "M8 1.8 13.5 4v4c0 3.2-2.2 5.2-5.5 6.2C4.7 13.2 2.5 11.2 2.5 8V4z",
	iconUndo:      "M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H7",
	iconBolt:      "M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z",
	iconBird:      "M2 13l4-3.5M6 9.5C4.5 6 6.5 3 9.5 3c1.7 0 2.9 1 3.1 2.4l2 .8-2 1.2c-.4 3-3 4.6-6.6 2.1zM10 5.6h.01",
	iconCopy:      "M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3",
	iconKeyboard:  "M1.5 4h13v8h-13zM4 6.5h.01M6.7 6.5h.01M9.4 6.5h.01M12 6.5h.01M5 9.5h6",
	iconSignOut:   "M6.5 2.5h-4v11h4M10 5l3 3-3 3M13 8H6",
	iconOffline:   "M2 2l12 12M4 6.5a6.5 6.5 0 0 1 1.7-1M8.5 4.2A6.5 6.5 0 0 1 12 6.5M5.6 9a4 4 0 0 1 1.7-.9M9.8 8.7l.6.4M8 12h.01",
	iconArrowUp:   "M8 13V3M3.5 7.5 8 3l4.5 4.5",
}
