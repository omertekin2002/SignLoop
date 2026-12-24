# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The workspace's Python image. Built, tested and pushed with `bun run sandbox:image`
# (apps/web/scripts/sandbox-image.ts); docs/sandbox-toolset.md explains every part.
# Everything it downloads is pinned: the base by digest, Ubuntu packages by snapshot date and
# version, Python packages and data by hash. Nothing can be installed in the finished image.
FROM vcr.vercel.com/vercel/sandbox/universal@sha256:bb88c61f27c6f63dacaafe1443ecd793b004d410493a0d9317a54ef24b91b0c1 AS base
USER root
WORKDIR /
ENV SOURCE_DATE_EPOCH=1797638400

FROM base AS data
COPY data.lock /data.lock
RUN mkdir /data && cd /data && grep -v '^#' /data.lock | while read -r sha name url; do \
      curl -fsSL --retry 3 -o "$name" "$url" && echo "$sha  $name" | sha256sum -c -; done

# docopt is the only package without a wheel. It is built here, offline, by the locked setuptools,
# and the result must match the hash in wheels.lock.
FROM base AS wheels
COPY requirements.lock /lock/
COPY --from=data /data/docopt-0.6.2.tar.gz /src/
RUN sed -n '/^setuptools==/,/^    #/p' /lock/requirements.lock | grep -v '#' | sed '$ s/ \\$//' > /lock/build.txt \
 && pip download -q --require-hashes --no-deps --only-binary :all: -d /src -r /lock/build.txt
RUN --network=none pip install -q --break-system-packages --no-index --no-deps --target /tools /src/setuptools-*.whl \
 && mkdir /build /wheels && tar -xzf /src/docopt-0.6.2.tar.gz -C /build --strip-components=1 && cd /build \
 && PYTHONPATH=/tools python3 setup.py -q bdist_wheel -d /wheels \
 && cd /wheels && sha256sum -- *.whl > SHA256SUMS && cat SHA256SUMS

FROM base AS build
COPY apt.lock /lock/
RUN snapshot=$(sed -n 's/^# snapshot //p' /lock/apt.lock) \
 && apt-get -qq update --snapshot "$snapshot" \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends --snapshot "$snapshot" \
      $(grep -v '^#' /lock/apt.lock) >/dev/null \
 && apt-get clean
COPY requirements.lock wheels.lock /lock/
COPY --from=wheels /wheels /wheels
COPY --from=data /data /data
# Debian's own `packaging` has no RECORD, so pip cannot replace it: --ignore-installed, and Debian's
# copy is deleted below. --prefix would put the packages outside sys.path.
RUN sed '/^docopt==/,/^    #/d' /lock/requirements.lock > /lock/locked.txt \
 && pip install -q --break-system-packages --ignore-installed --no-deps --no-cache-dir --no-compile \
      --only-binary :all: --require-hashes -r /lock/locked.txt \
 && cd / && pip install -q --break-system-packages --ignore-installed --no-deps --no-index --no-compile \
      --require-hashes -r /lock/wheels.lock
COPY jail/assemble.py allowed-executables.txt libreoffice.xcd fonts.conf matplotlibrc /image/
RUN python3 -I -B /image/assemble.py system

FROM base AS guest
COPY jail limits.json allowed-executables.txt /image/
RUN python3 -I -B /image/assemble.py guest

# One layer without what the build deleted, and a small one with the guest's own files.
FROM scratch AS rootfs
COPY --from=build / /
COPY --from=guest /guest/ /
ENV PATH=/usr/bin:/usr/sbin LANG=C.UTF-8 HOME=/vercel
WORKDIR /vercel
USER ubuntu

# manifest.json is generated from rootfs, so it can only be added after it.
FROM rootfs
COPY manifest.json /usr/share/signloop/manifest.json
