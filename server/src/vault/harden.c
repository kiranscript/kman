/* Process-hardening native add-on for safe mode: what harden.ts does by FFI, for safe mode, where FFI has no executable memory to use.
   Returns the name of the call that failed, or an empty string. */
#include <node_api.h>
#include <sys/resource.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

static napi_value harden(napi_env env, napi_callback_info info) {
  (void)info;
  const struct rlimit none = {0, 0};
  const char *failed = "";
#ifdef __linux__
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) failed = "prctl";
#endif
  if (setrlimit(RLIMIT_CORE, &none) != 0) failed = "setrlimit";
  napi_value result;
  return napi_create_string_utf8(env, failed, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
  napi_value f;
  if (napi_create_function(env, "harden", NAPI_AUTO_LENGTH, harden, NULL, &f) != napi_ok) return NULL;
  if (napi_set_named_property(env, exports, "harden", f) != napi_ok) return NULL;
  return exports;
}
