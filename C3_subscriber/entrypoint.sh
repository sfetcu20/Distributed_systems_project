#!/bin/bash
set -e

mkdir -p /mnt/bmp_data /root/.ssh
chmod 700 /root/.ssh
chmod 600 /root/.ssh/id_rsa /root/.ssh/authorized_keys

# SSH client config — no interactive prompts, explicit key, no host-key check
cat > /root/.ssh/config << 'EOF'
Host *
    StrictHostKeyChecking no
    UserKnownHostsFile /dev/null
    IdentityFile /root/.ssh/id_rsa
    User root
    BatchMode yes
    ConnectTimeout 10
    LogLevel ERROR
EOF
chmod 600 /root/.ssh/config

# SSH server config
cat >> /etc/ssh/sshd_config << 'EOF'
PermitRootLogin yes
PubkeyAuthentication yes
PasswordAuthentication no
AuthorizedKeysFile /root/.ssh/authorized_keys
StrictModes no
UsePAM no
ListenAddress 0.0.0.0
EOF
mkdir -p /var/run/sshd
/usr/sbin/sshd
echo "[C3] SSH server started"

# Wait for C4's SSH server to accept connections (up to 60s)
echo "[C3] Waiting for C4 SSH..."
for i in $(seq 1 30); do
    if ssh root@c4 "echo SSH_OK" 2>/dev/null | grep -q SSH_OK; then
        echo "[C3] SSH to C4 verified (attempt $i)"
        break
    fi
    sleep 2
done

echo "[C3] Starting Java subscriber..."
exec java -jar /app/c3.jar
