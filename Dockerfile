# Railway builds the agent from this file. eve serves its Nitro build on the
# PORT Railway sets.
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx eve build
CMD ["npx", "eve", "start", "--host", "0.0.0.0"]
