import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_any(self):
        open(__import__("os").environ.get("LISTENER_LOG", "listener.log"),"a").write(self.command+" "+self.path+"\n")
        self.send_response(200); self.send_header("Content-Length","0"); self.end_headers()
    do_GET=do_POST=do_any
    def log_message(self,*a): pass
http.server.ThreadingHTTPServer(("127.0.0.1",18999),H).serve_forever()
