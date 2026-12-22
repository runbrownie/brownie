-- Runs once on an empty Postgres volume (docker-entrypoint-initdb.d).
-- Owner role for migrate; a group role plus a non-owner login role for serve.
-- The passwords come from the postgres service's environment.
\getenv owner_password MINDMOUNT_OWNER_PASSWORD
\getenv server_password MINDMOUNT_SERVER_PASSWORD
CREATE ROLE mindmount_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE mindmount_app NOLOGIN;
CREATE ROLE mindmount_server LOGIN PASSWORD :'server_password' IN ROLE mindmount_app;
CREATE DATABASE mindmount OWNER mindmount_owner;
