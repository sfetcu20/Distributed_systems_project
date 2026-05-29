CREATE DATABASE IF NOT EXISTS bmp_storage;
USE bmp_storage;

CREATE TABLE IF NOT EXISTS images (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    job_id      VARCHAR(36)  NOT NULL UNIQUE,
    operation   VARCHAR(10)  NOT NULL,
    mode        VARCHAR(10)  NOT NULL,
    image_data  LONGBLOB     NOT NULL,
    file_size   INT UNSIGNED NOT NULL,
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
