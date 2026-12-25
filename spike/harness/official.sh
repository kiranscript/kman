#!/bin/sh
# The measured runs, one after another and with nothing else running. Results are what this prints.
# usage: official.sh "MODE STREAMS idle|busy|quick [ROUNDS]"...
cd "$(dirname "$0")/.." || exit 1
echo "machine: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2), $(nproc) threads, $(free -m | awk '/Mem/{print $2}') MB, $(uname -r)"
echo "node $(node --version), $(go version | cut -d' ' -f3), build $(sha256sum build/kman-spike | cut -c1-12), load before: $(cut -d' ' -f1-3 /proc/loadavg)"
for c; do node harness/bench.ts $c; done
echo finished
