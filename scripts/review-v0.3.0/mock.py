import http.server, json
class H(http.server.BaseHTTPRequestHandler):
    def do_any(self):
        n=int(self.headers.get('Content-Length') or 0); self.rfile.read(n)
        b=json.dumps({"id":"x","object":"chat.completion","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":5,"total_tokens":10}}).encode()
        self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
    do_GET=do_POST=do_any
    def log_message(self,*a): pass
http.server.ThreadingHTTPServer(('127.0.0.1',18590),H).serve_forever()
