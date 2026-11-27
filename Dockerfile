# Etapa 1: build
# node:20-slim: suficiente para todo el toolchain (vite 6 admite ^20, workbox-build >=20,
# vite-plugin-static-copy solo usa fs.cp/tinyglobby, compatibles con 20). pdfjs-dist declara
# engines >=22.13 pero solo se empaqueta (no se ejecuta) y npm sin engine-strict solo avisa (EBADENGINE).
FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

# Etapa 2: servicio estático sin privilegios (compatible con contenedor read_only + tmpfs)
FROM nginxinc/nginx-unprivileged:alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
# Blindaje de permisos: nginx corre como uid 101 y necesita leer la config (COPY conserva el modo del host)
USER root
RUN chmod 0644 /etc/nginx/conf.d/default.conf && chmod -R a+rX /usr/share/nginx/html
USER 101
EXPOSE 8080
