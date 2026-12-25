# The smallest image that holds what Node links to: glibc, libstdc++, libgcc_s and, from Debian, libatomic.
FROM debian:13-slim AS libs
RUN apt-get update -qq && apt-get install -qq -y libatomic1 >/dev/null && mkdir -p /out && cp -L /usr/lib/*-linux-gnu/libatomic.so.1 /out/
FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=libs /out/libatomic.so.1 /usr/lib/kman/libatomic.so.1
COPY kman-spike /usr/bin/kman
COPY kman-harden.node /usr/lib/kman/kman-harden.node
ENV LD_LIBRARY_PATH=/usr/lib/kman
USER 65532:65532
ENTRYPOINT ["/usr/bin/kman"]
