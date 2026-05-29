#!/bin/bash
set -e

mkdir -p /mnt/bmp_data /root/.ssh
chmod 700 /root/.ssh
chmod 600 /root/.ssh/id_rsa /root/.ssh/authorized_keys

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
echo "[C4] SSH server started on port 22"

echo "[C4] MPI worker ready — waiting for jobs dispatched by C3..."
exec tail -f /dev/null
