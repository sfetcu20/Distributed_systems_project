# ---- Stage 1: compile bmp_crypto (shared with C4) ----
FROM critoma/amd64_u24_noble_ism_security AS build_cpp
RUN apt-get update && apt-get install -y \
        g++ make \
        openmpi-bin libopenmpi-dev \
        libssl-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY c4_mpi_worker/bmp_crypto.cpp c4_mpi_worker/Makefile ./
RUN make

# ---- Stage 2: build Java fat jar ----
FROM critoma/amd64_u24_noble_ism_security AS build_java
RUN apt-get update && apt-get install -y openjdk-17-jdk maven \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY C3_subscriber/pom.xml .
RUN mvn dependency:go-offline -q
COPY C3_subscriber/src/ ./src/
RUN mvn package -q -DskipTests

# ---- Stage 3: runtime ----
FROM critoma/amd64_u24_noble_ism_security
RUN apt-get update && apt-get install -y \
        openjdk-17-jre-headless \
        openmpi-bin \
        libgomp1 \
        libssl3 \
        openssh-server \
        openssh-client \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /var/run/sshd /mnt/bmp_data /mnt/ssh_keys /root/.ssh
RUN chmod 700 /root/.ssh

WORKDIR /app
COPY --from=build_java /build/target/c3.jar /app/c3.jar
COPY --from=build_cpp  /build/bmp_crypto    /app/bmp_crypto
COPY C3_subscriber/entrypoint.sh            /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh /app/bmp_crypto

CMD ["/app/entrypoint.sh"]
