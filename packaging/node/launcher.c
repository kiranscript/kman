/* /usr/bin/kman in the .deb and the .rpm of the Node build. It starts the real executable, and adds safe mode where Node
   could not start without it.

   Node's compiler needs memory that it can write and then run. A unit with MemoryDenyWriteExecute=yes forbids that, and
   Node crashes there before any code of kman's own runs. The packaged unit asks for safe mode itself. An older unit
   does not: a copy of the Go kman's unit in /etc/systemd/system, or the one systemd still holds after an upgrade
   without a daemon-reload. So this tries what the compiler would do, and asks for safe mode when it is refused. It takes
   no restriction away. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#ifndef KMAN
#define KMAN "/usr/lib/kman/kman"
#endif
#define OPTIONS "--node-options="

static int may_compile(void) {
  const size_t size = (size_t)sysconf(_SC_PAGESIZE);
  char *page = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (page == MAP_FAILED) return 1; /* out of memory, which Node says better */
  page[0] = 0;
  const int allowed = mprotect(page, size, PROT_READ | PROT_EXEC) == 0;
  munmap(page, size);
  return allowed;
}

int main(int argc, char **argv) {
  int asked = argc < 1; /* with no name to put it after, the arguments stay as they are */
  for (int i = 1; i < argc; i++) asked |= strncmp(argv[i], OPTIONS, strlen(OPTIONS)) == 0;
  if (asked || may_compile()) {
    execv(KMAN, argv);
  } else {
    char **safe = calloc((size_t)argc + 2, sizeof *safe);
    if (!safe) {
      fprintf(stderr, "kman: start " KMAN ": %s\n", strerror(errno));
      return 1;
    }
    safe[0] = argv[0];
    safe[1] = OPTIONS "--jitless";
    memcpy(safe + 2, argv + 1, (size_t)argc * sizeof *argv); /* the NULL at the end too */
    execv(KMAN, safe);
    free(safe);
  }
  fprintf(stderr, "kman: start " KMAN ": %s\n", strerror(errno));
  return 1;
}
