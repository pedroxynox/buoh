# ADR-0006: Alojamiento productivo en Render

- **Estado:** Aceptada; complementada por [ADR-0013](0013-publicacion-del-sitio-en-render.md) (publicación del sitio oficial), por [ADR-0016](0016-alojamiento-del-sistema-de-datos.md) (alojamiento del worker y almacenamiento de objetos), por [ADR-0018](0018-sistema-de-datos-en-produccion.md) (región y despliegue del sistema de datos) y por [ADR-0019](0019-api-cuentas-y-auditoria.md) (el servicio web de la API y la web); sustituida por [ADR-0028](0028-produccion-en-un-vps-de-ovhcloud.md) desde el día de la mudanza de producción a un VPS de OVHcloud (ADR-0028 §12), cuyos PR empiezan el 2026-12-09 (ADR-0028 §1)
- **Fecha:** 2026-10-23
- **Ámbito:** Despliegue posterior a Fase 1
- **Decisores:** Propietario de buoh

## Contexto

El plan de Fase 1 difiere el despliegue productivo y exige que el diseño sea portable a Render y a almacenamiento S3-compatible (§4 y §10). El propietario confirmó que la base de datos, la API y la web se alojarán en Render. No decidió dónde se aloja `market-data-worker` ni cómo se distribuye la app móvil.

Render ofrece PostgreSQL gestionado, servicios web y background workers. Sus servicios tienen sistema de archivos efímero salvo que se les monte un disco persistente, y no ofrece almacenamiento de objetos S3-compatible propio; su documentación remite a un proveedor S3 externo para archivos compartidos.

## Decisión

- **PostgreSQL:** Render Postgres.
- **API** (`apps/api`, Fastify) y **web** (`apps/web`, Next.js): servicios web de Render.

Siguen pendientes, sin decidir en esta ADR:

- dónde se aloja `market-data-worker` (Render ofrece background workers, pero el propietario no lo ha confirmado);
- el proveedor S3-compatible productivo, que Render no cubre, y su región;
- la compilación y distribución de la app móvil.

Desde el 2026-10-29, [ADR-0016](0016-alojamiento-del-sistema-de-datos.md) decide los dos primeros: el worker va en un background worker de Render, y el almacenamiento de objetos es Cloudflare R2. Las regiones se eligen en el PR de despliegue.

Esta ADR no autoriza a desplegar ni a crear `apps/api`, `apps/web`, `apps/mobile` o `render.yaml` en Fase 1: siguen diferidos por el plan. Desde el 2026-10-26, [ADR-0013](0013-publicacion-del-sitio-en-render.md) autoriza `render.yaml` solo para publicar el sitio oficial como sitio estático gratuito; para todo lo demás, esta frase sigue valiendo.

## Consecuencias

- Donde se aloje, el worker no confía su durabilidad al disco local: el log raw-first de [ADR-0005](0005-persistencia-local-y-formato-fisico-f1-3.md) escribe solo en PostgreSQL y en almacenamiento S3-compatible, así que también funcionaría en Render.
- La configuración y los secretos llegan por variables de entorno `BUOH_*`, que Render gestiona por servicio.
- Antes de desplegar hay que separar en PostgreSQL un rol dueño de las tablas de un rol de ejecución que solo pueda insertar y leer.

## Referencias verificadas

- [Render: discos persistentes y sistema de archivos efímero](https://render.com/docs/disks)
- [Render: tipos de servicio, incluidos background workers](https://render.com/docs/service-types)
- [Render: solicitud abierta de almacenamiento de objetos propio](https://feedback.render.com/features/p/cloud-object-storage)

El contenido de fuentes externas fue reformulado para cumplir restricciones de licencia.
