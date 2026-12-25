/* The one piece of C: what harden.ts does by FFI, for safe mode. */
#include <node_api.h>
#include <sys/resource.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
static napi_value harden(napi_env env, napi_callback_info info) {
  (void)info;
  struct rlimit none = {0, 0};
  int code = 0;
#ifdef __linux__
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) code = 1;
#endif
  if (setrlimit(RLIMIT_CORE, &none) != 0) code = 2;
  napi_value v;
  napi_create_int32(env, code, &v);
  return v;
}
NAPI_MODULE_INIT() {
  napi_value f;
  napi_create_function(env, "harden", NAPI_AUTO_LENGTH, harden, NULL, &f);
  napi_set_named_property(env, exports, "harden", f);
  return exports;
}
