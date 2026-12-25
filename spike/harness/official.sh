#!/bin/sh
# The measured runs, one after another and with nothing else running. Results are what this prints.
cd "$(dirname "$0")/.." || exit 1
echo "machine: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2), $(nproc) threads, $(free -m | awk '/Mem/{print $2}') MB, $(uname -r)"
echo "node $(node --version), $(go version | cut -d' ' -f3), commit $(git rev-parse --short HEAD), load before: $(cut -d' ' -f1-3 /proc/loadavg)"
for c in "fast 256 idle" "fast 256 busy" "safe 32 idle" "safe 32 busy" "safe 256 idle 3" "fast 256 quick 3" "safe 256 quick 3"; do node harness/bench.ts $c; done
echo finished
