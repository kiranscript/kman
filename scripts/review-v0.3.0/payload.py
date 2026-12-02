import sys
CB = "http://127.0.0.1:18999"
def payload(name):
    return ('<script>window.pwned=%r</script>' % name + '"><img src=%s/img/%s onerror="window.pwned=1">' % (CB, name)
        + '</bdi></code></div><a href="javascript:window.pwned=1">j</a>'
        + '<div hx-get="%s/hx/%s" hx-trigger="load" hx-on::load="window.pwned=1">h</div>' % (CB, name)
        + '<iframe src="%s/frame/%s"></iframe><link rel=stylesheet href="%s/css/%s"><form action="%s/form/%s"><button>x</button></form>' % (CB,name,CB,name,CB,name)
        + " {{.Secret}} ${7*7} <% x %> ‮evil‬​\r\nשלום " + "W"*120 + " " + name)
if __name__ == "__main__":
    print(payload(sys.argv[1]), end="")
