# Official release binary is checksum-verified by storage-fixture.ts before COPY.
FROM public.ecr.aws/docker/library/debian:bookworm-slim
COPY minio.deb /tmp/minio.deb
RUN dpkg-deb --extract /tmp/minio.deb /
ENTRYPOINT ["/usr/local/bin/minio"]
