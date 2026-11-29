FROM node:18-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:prod

FROM nginx:alpine
COPY --from=build /app/dist/elearning-frontend/browser /usr/share/nginx/html
# L'adresse du backend vient de la variable BACKEND_HOST (Railway), injectée au démarrage
COPY nginx.conf /etc/nginx/nginx.conf.template
ENV BACKEND_HOST=itecom-groupe-native-production.up.railway.app
EXPOSE 4200
CMD ["/bin/sh", "-c", "envsubst '${BACKEND_HOST}' < /etc/nginx/nginx.conf.template > /etc/nginx/nginx.conf && exec nginx -g 'daemon off;'"]
