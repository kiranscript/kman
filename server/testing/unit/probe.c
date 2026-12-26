/* The two system calls that probe.cjs needs and Node has no function for. Each returns a result, or minus the error. */
#define _GNU_SOURCE
#include <errno.h>
#include <node_api.h>
#include <sys/mman.h>

static napi_value number(napi_env env, int n) {
  napi_value result;
  return napi_create_int32(env, n, &result) == napi_ok ? result : NULL;
}

/* A file that is only in memory. */
static napi_value memory_file(napi_env env, napi_callback_info info) {
  (void)info;
  int fd = memfd_create("probe", 0);
  return number(env, fd < 0 ? -errno : fd);
}

/* Memory that can be both written and run. */
static napi_value writable_code(napi_env env, napi_callback_info info) {
  (void)info;
  void *p = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (p == MAP_FAILED) return number(env, -errno);
  munmap(p, 4096);
  return number(env, 0);
}

NAPI_MODULE_INIT() {
  napi_property_descriptor functions[] = {
      {"memoryFile", NULL, memory_file, NULL, NULL, NULL, napi_default, NULL},
      {"writableCode", NULL, writable_code, NULL, NULL, NULL, napi_default, NULL},
  };
  return napi_define_properties(env, exports, 2, functions) == napi_ok ? exports : NULL;
}
