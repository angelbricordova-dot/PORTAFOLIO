// Punto de entrada de Vercel: todo lo que empieza por /api (y /media, por una redirección interna) pasa por aquí.
import handler from "../server/api.mjs";

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
