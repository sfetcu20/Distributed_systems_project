# ---- Stage 1: compile bmp_crypto ----
FROM critoma/amd64_u24_noble_ism_security AS build
RUN apt-get update && apt-get install -y \
        g++ make \
        openmpi-bin libopenmpi-dev \
        libssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY c4_mpi_worker/bmp_crypto.cpp c4_mpi_worker/Makefile ./
RUN make

# ---- Stage 2: runtime ----
FROM critoma/amd64_u24_noble_ism_security
RUN apt-get update && apt-get install -y \
        openmpi-bin \
        libgomp1 \
        libssl3 \
        openssh-server \
    && rm -rf /var/lib/apt/lists/*

# SSH server: allow root login with public-key auth
RUN mkdir -p /var/run/sshd && \
    echo 'PermitRootLogin yes'      >> /etc/ssh/sshd_config && \
    echo 'PubkeyAuthentication yes' >> /etc/ssh/sshd_config && \
    echo 'StrictModes no'           >> /etc/ssh/sshd_config

RUN mkdir -p /mnt/bmp_data /mnt/ssh_keys /root/.ssh
RUN chmod 700 /root/.ssh

WORKDIR /app
COPY --from=build /build/bmp_crypto /app/bmp_crypto
COPY c4_mpi_worker/entrypoint.sh    /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh /app/bmp_crypto

EXPOSE 22
CMD ["/app/entrypoint.sh"]
