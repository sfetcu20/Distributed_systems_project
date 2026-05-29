FROM critoma/amd64_u24_noble_ism_security

RUN apt-get update && apt-get install -y rabbitmq-server && \
    rm -rf /var/lib/apt/lists/*

# Enable the management UI (nice for debugging)
RUN rabbitmq-plugins enable --offline rabbitmq_management
# Allow guest user to connect from non-localhost (needed for Docker)

COPY rabbitmq.conf /etc/rabbitmq/rabbitmq.conf
RUN sed -i 's/\r//' /etc/rabbitmq/rabbitmq.conf

EXPOSE 5672 15672

CMD ["rabbitmq-server"]