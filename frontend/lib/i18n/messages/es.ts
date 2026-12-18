/**
 * Spanish catalog. Typed against `MessageKey`, so this file cannot gain a key
 * English does not have, and cannot drop one, without `tsc` failing.
 *
 * Placeholder names must match English exactly (lib/i18n/catalog.spec.ts diffs
 * them per key and fails the test run on drift); word order and grammar may
 * differ freely, which is the whole point of ICU over string concatenation.
 *
 * Glossary (see the PR description):
 *   stream → stream (borrowed technical term), streams → streams
 *   wallet → billetera, claim → reclamar, withdraw → retirar
 *   deposit → depósito, payer → pagador, payee/recipient → beneficiario
 *   network → red, contract → contrato, on-chain → on-chain
 * Amounts use Spanish conventions: decimal comma, dot grouping (`es` in Intl).
 */

import type { MessageKey } from "./en";

export const es: Record<MessageKey, string> = {
  "brand.name": "StreamPay",
  "brand.tagline": "Pagos en streaming sobre Stellar",
  "brand.footer": "StreamPay • Pagos continuos en streaming para la red Stellar",

  "chrome.skipToContent": "Saltar al contenido principal",
  "chrome.networkLive": "● Stellar {network}",
  "chrome.localeLabel": "Idioma",
  "chrome.networkText": "Stellar {network}",
  "chrome.contractLabel": "contrato {shortId}",
  "chrome.contractAria": "ID del contrato de streaming {contractId} — abre el explorador de bloques",
  "chrome.contractUnset": "ID de contrato no configurado",
  "chrome.walletOnNetwork": "La billetera está en {network}",
  "chrome.appSignsFor": "Esta aplicación firma para {network}.",
  "chrome.mismatchBody": "Las transacciones fallarán hasta que la billetera coincida.",
  "chrome.dismissWarning": "Descartar advertencia de red",
  "chrome.dashboard": "Panel",
  "chrome.backToDashboard": "Volver al panel",
  "chrome.goToAppHome": "Ir al inicio de la aplicación",
  "chrome.apiDocs": "Documentación de API ↗",
  "chrome.simulatorLink": "Simulador de acumulación →",

  "toast.region": "Notificaciones",
  "toast.type.success": "Éxito",
  "toast.type.error": "Error",
  "toast.type.info": "Información",
  "toast.dismiss":
    "Cerrar notificación de {type, select, success {éxito} error {error} other {información}}",

  "settings.navigation": "Ajustes",
  "settings.title": "Ajustes",
  "settings.description": "Gestiona notificaciones, webhooks, preferencias de telemetría y apariencia del navegador.",
  "settings.notifications": "Notificaciones",
  "settings.theme.title": "Apariencia",
  "settings.theme.description": "Elige un tema claro u oscuro, o sigue la configuración de tu dispositivo.",
  "settings.theme.light": "Claro",
  "settings.theme.dark": "Oscuro",
  "settings.theme.system": "Sistema",
  "settings.theme.current": "Tema actual: {theme}.",
  "settings.webhooks": "Webhooks",
  "settings.telemetry": "Telemetría",
  "telemetry.title": "Telemetría y trazado",
  "telemetry.description": "Elige si este navegador exporta trazas de diagnóstico. La elección se aplica de inmediato y se guarda en este dispositivo.",
  "telemetry.scope": "Esta preferencia controla las trazas del lado del navegador y las solicitudes de correlación de transacciones. El trazado del lado del servidor lo gestiona el despliegue.",
  "telemetry.statusEnabled": "La telemetría está activada.",
  "telemetry.statusDisabled": "La telemetría está desactivada.",
  "telemetry.toggleLabel": "Permitir telemetría de diagnóstico",
  "telemetry.toggleHelp": "Cuando está desactivada, este navegador deja de exportar spans y datos de correlación de transacciones.",
  "telemetry.collectedTitle": "Qué contiene la telemetría",
  "telemetry.spans": "Los spans de traza pueden incluir nombres y tipos de operación, estado de éxito o error, marcas de tiempo y duración, IDs de traza y span generados, relaciones de padre y enlace, nombre y versión del servicio de la aplicación, nombres de eventos y atributos saneados.",
  "telemetry.correlation": "Tras una transacción, los datos de correlación pueden incluir su hash, el contexto de traza y un ID de stream opcional. Se envían al indexador configurado para que un evento de ledger posterior pueda enlazarse con su traza del navegador.",
  "telemetry.destinations": "Los spans completados se envían al recolector OTLP HTTP configurado por NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT (por defecto: http://localhost:4318/v1/traces). Los datos de correlación se envían al indexador configurado por NEXT_PUBLIC_INDEXER_URL (por defecto: http://localhost:8787).",
  "telemetry.privacyTitle": "Filtrado y límites",
  "telemetry.privacy": "Los atributos de telemetría omiten los campos llamados amount, balance, deposit o withdrawn. Los campos de dirección se reducen a un prefijo de 8 caracteres; las URL de webhook se reducen a su origen; las direcciones de correo solo exponen el dominio; y los ID de Telegram solo exponen los últimos cuatro caracteres. Los patrones de clave secreta y los tokens bearer se redactan del texto de error. Otros nombres de diagnóstico y detalles de error pueden seguir incluyéndose, así que evita introducir información sensible en ellos.",
  "telemetry.storage": "Esta elección se guarda en localStorage bajo streampay:telemetryConsent. Sin una elección guardada, la telemetría permanece activada, igual que el valor por defecto anterior.",

  "home.kicker": "SOROBAN · STELLAR",
  "home.title": "⚡ StreamPay",
  "home.settings": "Ajustes",
  "home.browse": "Explorar el directorio →",
  "home.unitsWord": "unidades",
  "home.tagline":
    "Streams de pago continuos por segundo: nóminas, vesting, suscripciones. Conecta Freighter para empezar.",
  "home.connect": "Conectar Freighter",
  "home.connectedLabel": "Conectado:",
  "home.connectedAs": "Conectado: {address}",
  "home.fetchById": "Buscar stream por ID",
  "home.streamIdPlaceholder": "ID del stream",
  "home.fetch": "Buscar stream",
  "home.fetching": "Buscando…",
  "home.yourStreams": "Tus streams",
  "home.discoverOnchain": "Descubrir on-chain",
  "home.discovered":
    "{count, plural, =0 {No se encontró ningún stream} one {Se encontró # stream} other {Se encontraron # streams}} on-chain.",
  "home.streamLoaded": "Stream #{id} cargado.",
  "home.streamNotFound": "Stream no encontrado. Comprueba el ID e inténtalo de nuevo.",
  "home.enterStreamId": "Introduce un ID de stream.",
  "home.created": "Stream #{id} creado.",
  "home.batchCreated":
    "{count, plural, one {# stream creado} other {# streams creados}}: {ids}.",
  "home.noFundsClaimAll":
    "No hay fondos disponibles para reclamar en {count, plural, one {# stream} other {# streams}}.",
  "home.noClaimableStreams": "No se encontraron streams reclamables.",
  "home.claimAllSuccess":
    "Se reclamaron {amounts} de {count, plural, one {# stream} other {# streams}} correctamente.",
  "home.claimAllSkipped":
    "{count, plural, one {# stream fue} other {# streams fueron}} omitido o no era reclamable.",
  "home.claimAllMore":
    "Quedan más streams (desplazamiento de continuación {offset, number}). Selecciona «Reclamar todo» de nuevo para procesar la siguiente página.",
  "claimAll.button": "⚡ Reclamar todo",
  "claimAll.buttonTitle":
    "Reclamar todos los fondos acumulados de tus streams en transacciones de hasta 20 streams",
  "claimAll.preparing": "Preparando la reclamación…",
  "claimAll.buttonRunning": "Reclamando {current}/{total}…",
  "claimAll.buttonAwaitingConfirm": "Confirma abajo",
  "claimAll.resumeButton": "Reanudar reclamación",
  "claimAll.cancel": "Cancelar",
  "claimAll.done": "Listo",
  "claimAll.title": "Progreso de reclamar todo",
  "claimAll.preflight.heading": "Antes de reclamar",
  "claimAll.preflight.summary":
    "Esta reclamación cubre {streams, plural, one {# stream} other {# streams}} en {transactions, plural, one {# transacción} other {# transacciones}}. Cada transacción necesita su propia firma de billetera.",
  "claimAll.preflight.estimated": "Importe reclamable estimado",
  "claimAll.preflight.noEstimate": "No se pudieron estimar los importes reclamables.",
  "claimAll.preflight.confirmLabel":
    "Entiendo que esto envía {count, plural, one {# transacción separada} other {# transacciones separadas}} y necesita una firma de billetera para cada una.",
  "claimAll.preflight.confirmButton": "Empezar a reclamar",
  "claimAll.progress.transactions":
    "Transacción {confirmed} de {total} confirmada.",
  "claimAll.progress.settled":
    "{count, plural, one {# stream liquidado} other {# streams liquidados}}.",
  "claimAll.progress.skipped":
    "{count, plural, one {# stream omitido} other {# streams omitidos}}.",
  "claimAll.chunk.label": "Transacción {index} de {total}",
  "claimAll.chunk.streams":
    "{count, plural, one {# stream en este bloque} other {# streams en este bloque}}",
  "claimAll.chunk.status":
    "{status, select, pending {Pendiente} signing {Esperando la firma} submitted {Enviada} confirmed {Confirmada} failed {Fallida} other {{status}}}",
  "claimAll.chunk.outcome":
    "{settled, plural, =0 {ninguno liquidado} one {# liquidado} other {# liquidados}}, {skipped, plural, =0 {ninguno omitido} one {# omitido} other {# omitidos}}",
  "claimAll.chunk.failure":
    "{kind, select, signatureRejected {La billetera rechazó la firma.} rpc {Error de red o RPC.} walletChanged {Cambió la cuenta de la billetera.} walletDisconnected {La billetera se desconectó.} interrupted {Interrumpido al recargar la página.} unknown {La transacción falló.} other {{kind}}}",
  "claimAll.paused.heading": "Reclamación pausada",
  "claimAll.paused.body":
    "{confirmed} de {total} transacciones confirmadas. Las reclamaciones completadas siguen liquidadas; reanuda desde la transacción {next}.",
  "claimAll.paused.noProgress":
    "Todavía no se confirmó ninguna transacción. Reanuda desde la transacción {next}.",
  "claimAll.failures.heading": "Streams omitidos",
  "claimAll.failures.line": "{reason} (stream #{id})",
  "claimAll.failures.retryableTag": "Se puede reintentar después",
  "claimAll.failures.nonRetryableTag": "No se puede reintentar",
  "claimAll.failures.retryableSummary":
    "{count, plural, one {# stream omitido se puede reintentar después} other {# streams omitidos se pueden reintentar después}}.",
  "claimAll.reason.streamNotFound": "No se encontró el stream.",
  "claimAll.reason.streamNotActive": "El stream ya no está activo.",
  "claimAll.reason.mathOverflow": "El saldo del stream desbordó.",
  "claimAll.reason.notAuthorized":
    "Esta billetera no está autorizada para el stream.",
  "claimAll.reason.nothingToWithdraw":
    "No había nada reclamable en este stream.",
  "claimAll.reason.unknown": "Código de error del contrato {code}.",
  "claimAll.completed.heading": "Reclamación completada",
  "claimAll.completed.totals": "Totales reclamados",
  "claimAll.completed.summary":
    "{settled, plural, one {# stream liquidado} other {# streams liquidados}} en {confirmed} de {total} transacciones.",
  "claimAll.toast.paused":
    "Reclamación pausada en la transacción {next} de {total}. Las transacciones completadas siguen liquidadas.",
  "claimAll.toast.singleFailed": "La reclamación falló: {reason}",
  "claimAll.walletMismatch":
    "La billetera conectada no coincide con la que inició esta reclamación. Vuelve a conectar esa billetera para reanudar.",
  "home.withdrew": "Se retiraron {amount} del stream #{id}.",
  "home.claimed": "Se reclamaron {amount} del stream #{id}.",
  "home.toppedUp": "Stream #{id} recargado con {amount}.",
  "home.cancelled": "Stream #{id} cancelado.",
  "home.statusChanged":
    "El stream #{id} ahora está {status, select, active {activo} cancelled {cancelado} depleted {agotado} completed {completado} paused {pausado} other {{status}}}.",
  "home.streamEvent":
    "Stream #{id}: {event, select, stream_created {creado} withdrawn {fondos retirados} stream_cancelled {cancelado} stream_topped_up {recargado} stream_paused {pausado} stream_resumed {reanudado} other {actualizado}}.",
  "stream.sponsorshipEnabled": "Las reclamaciones patrocinadas están activadas.",
  "stream.nothingAccrued": "Todavía no se ha acumulado nada.",
  "stream.sponsoredClaimed":
    "Se reclamaron {amount}; el patrocinador pagó la comisión. Transacción {txHash}.",
  "stream.amountExceedsAvailable":
    "El importe supera el saldo acumulado ({amount}). Prueba «Retirar máximo».",

  "address.accrualUpdated":
    "Acumulación actualizada. {count, plural, one {# stream activo continúa} other {# streams activos continúan}}.",
  "address.addressCopied": "Dirección copiada al portapapeles.",
  "address.copyFailed": "No se pudo copiar la dirección. Selecciónala y cópiala manualmente.",

  "txBuilder.contractRequired": "La ID del contrato es obligatoria.",
  "txBuilder.contractInvalid": "La ID del contrato debe ser una dirección de contrato Stellar válida que empiece por C...",
  "txBuilder.sourceRequired": "La cuenta de origen es obligatoria.",
  "txBuilder.sourceInvalid": "La cuenta de origen debe ser una cuenta Stellar válida que empiece por G...",
  "txBuilder.functionRequired": "Selecciona un punto de entrada del contrato.",
  "txBuilder.walletRequired": "Conecta una wallet antes de enviar una transacción.",
  "txBuilder.sourceMismatch":
    "La cuenta de origen debe coincidir con la wallet conectada. Cambia la cuenta de origen o usa la dirección de la wallet conectada.",
  "txBuilder.simulated": "{functionName} se simuló en Testnet.",
  "txBuilder.restoreRequired":
    "La simulación requiere un preámbulo de restauración antes de enviar esta llamada. Restaura primero las entradas archivadas.",
  "txBuilder.simulationFailed": "La simulación falló; la transacción no se firmó ni se envió.",
  "txBuilder.executed": "{functionName} se envió a Testnet. Transacción {hash}.",
  "txBuilder.executionFailed":
    "La transacción se incluyó, pero falló en la cadena. Consulta el XDR del resultado a continuación.",

  "passkey.registered": "Passkey registrada. Clave P-256 x={key}… registrada en la cadena.",
  "passkey.notRegistered": "No hay una passkey registrada para esta dirección. Regístrala primero.",
  "passkey.claimed": "Aserción verificada en la cadena. Tu retiro del stream se ha procesado.",

  "home.walletMissing": "Freighter no detectado: instala la extensión y vuelve a cargar.",
  "home.walletNoAddress": "Freighter no devolvió ninguna dirección.",
  "home.walletFailed": "Error al conectar la billetera: {reason}",

  "empty.dashboard.title": "Aún no hay streams",
  "empty.dashboard.body":
    "Tus streams de pago aparecerán aquí. Crea tu primer stream arriba o explora el directorio.",
  "empty.dashboard.action": "Explorar el directorio",
  "empty.listings.title": "No se encontraron listados",
  "empty.listings.body":
    "Aún no hay streams públicos que coincidan con los filtros actuales. Los listados permanecen ocultos hasta que suficientes streams compartan las mismas bandas; activa arriba «Mostrar streams con baja anonimidad» para ver los raros.",
  "empty.listings.action": "Crear un stream",
  "empty.analytics.title": "No hay streams que analizar",
  "empty.analytics.body":
    "Introduce una dirección de Stellar arriba o crea tu primer stream para ver el historial de acumulación y las previsiones de ingresos.",
  "empty.analytics.action": "Crear un stream",

  "pay.loading.title": "Resolviendo el enlace de pago",
  "pay.loading.body": "Verificando el compromiso criptográfico en Stellar Soroban…",
  "pay.invalid.title": "Enlace de pago no válido",
  "pay.invalid.body":
    "Esta referencia de enlace de pago está mal formada, dañada o ha caducado.",
  "pay.invoice.kicker": "Factura del enlace de pago",
  "pay.invoice.title": "Stream #{id}",
  "pay.invoice.active": "Stream activo",
  "pay.invoice.availableLabel": "Disponible para reclamar ahora mismo",
  "pay.invoice.streaming": "Transmitiendo linealmente en tiempo real",
  "pay.invoice.progress": "Progreso: {percent}",
  "pay.invoice.total": "Total: {amount} {unit, select, tokens {Tokens} other {unidades}}",
  "pay.invoice.unit.tokens": "Tokens",
  "pay.invoice.payer": "Pagador (emisor)",
  "pay.invoice.payee": "Beneficiario (receptor)",
  "pay.invoice.payeeProtected": "🔒 Vinculación ofuscada protegida",
  "pay.invoice.token": "Contrato del token",
  "pay.invoice.alreadyClaimed": "Ya reclamado",
  "pay.invoice.endTime": "Hora de fin",
  "pay.wallet.connected": "Billetera conectada",
  "pay.wallet.verified": "✓ Beneficiario verificado",
  "pay.wallet.mismatch": "✕ El beneficiario no coincide",
  "pay.error.heading": "Problema de verificación o reclamación",
  "pay.error.noWallet":
    "Billetera Freighter no detectada. Instala Freighter para reclamar.",
  "pay.error.rejected": "Autorización de la billetera rechazada.",
  "pay.error.bindingMismatch":
    "La billetera conectada no coincide con la vinculación ofuscada del beneficiario de este stream.",
  "pay.action.connectAndClaim": "Conectar Freighter y reclamar",
  "pay.action.claiming": "Enviando la reclamación a Stellar…",
  "pay.action.claim": "Reclamar {amount} Tokens",
  "pay.action.switchAccount": "Cambiar de cuenta (el beneficiario no coincide)",
  "pay.action.nothingToClaim": "No hay fondos acumulados para reclamar",
  "pay.note":
    "No se requiere contraseña ni crear una cuenta. Protegido por contratos inteligentes de Stellar Soroban.",
  "pay.terminal.cancelledTitle": "Stream cancelado",
  "pay.terminal.depletedTitle": "Stream agotado",
  "pay.terminal.completedTitle": "Stream completado",
  "pay.terminal.cancelledBody":
    "Este stream de pago se canceló on-chain. El escrow restante se dividió y se reembolsó.",
  "pay.terminal.depletedBody":
    "El beneficiario ya ha reclamado todos los tokens bloqueados en este stream.",
  "pay.terminal.completedBody":
    "Este stream ha concluido y no queda ningún saldo sin cobrar.",
  "pay.terminal.streamId": "ID del stream",
  "pay.terminal.totalFunded": "Total financiado",
  "pay.terminal.totalWithdrawn": "Total retirado",
  "pay.terminal.status": "Estado",
  "pay.receipt.title": "Fondos reclamados correctamente",
  "pay.receipt.body":
    "Los fondos acumulados de tu stream se han transferido directamente a tu billetera en Stellar.",
  "pay.receipt.claimedAmount": "Importe reclamado",
  "pay.receipt.recipientWallet": "Billetera del beneficiario",
  "pay.receipt.txHash": "Hash de la transacción",
  "pay.receipt.explorer": "Ver en Stellar Expert ↗",

  "meta.pay.notFound.title": "StreamPay — Enlace de pago no encontrado",
  "meta.pay.notFound.description":
    "Esta referencia de enlace de pago de StreamPay no es válida o no se pudo resolver on-chain.",
  "meta.pay.notFound.ogTitle": "StreamPay — Enlace de pago no válido",
  "meta.pay.notFound.ogDescription": "Referencia de stream no válida o caducada.",
  "meta.pay.status.active": "Stream activo",
  "meta.pay.status.cancelled": "Stream cancelado",
  "meta.pay.status.depleted": "Stream totalmente reclamado",
  "meta.pay.status.completed": "Stream completado",
  "meta.pay.title": "{status} · {amount} {unit} | {brand}",
  "meta.pay.description":
    "Pago continuo en streaming sobre Stellar (Soroban). Depósito total: {amount} {unit}. Abre este enlace para conectar una billetera y reclamar los fondos acumulados.",

  "form.depositLabel": "Depósito (unidades más pequeñas)",
  "form.depositHint":
    "Importe total a bloquear en el stream, en la unidad más pequeña del token (stroops para XLM, 7 decimales).",
  "form.durationLabel": "Duración (días)",
  "form.recipientLabel": "Beneficiario",
  "form.required": "obligatorio",
  "form.heading": "Crear un stream",
  "form.srDescription":
    "Rellena los campos siguientes para crear un stream de pago por segundo en Stellar. Los campos obligatorios están marcados con un asterisco (*).",
  "form.tokenLabel": "ID del contrato del token",
  "form.tokenPlaceholder": "C… (ID del Stellar Asset Contract del activo)",
  "form.tokenHint":
    "Introduce el ID del Stellar Asset Contract (SAC) del token que quieres transmitir. Empieza por la letra C.",
  "form.recipientHint":
    "Introduce la dirección de Stellar del beneficiario del stream: una clave pública (G…) o un contrato (C…), como una multifirma.",
  "form.nativeContractNote": "XLM nativo se transmite a través de su Stellar Asset Contract: {contractId}",
  "form.asset": "Activo",
  "form.assetNative": "XLM nativo",
  "form.assetContract": "Contrato de token (estilo USDC)",
  "form.cancelableLabel": "¿El beneficiario puede cancelar?",
  "form.yes": "Sí (cancelable)",
  "form.no": "No (solo el emisor)",
  "form.submit": "Crear stream",
  "form.submitting": "Creando el stream…",
  "form.preview.aria": "Vista previa del stream",
  "form.preview.title": "Vista previa del stream",
  "form.preview.totalDeposit": "Depósito total",
  "form.preview.dailyRate": "Tasa de flujo diaria",
  "form.preview.perSecondRate": "Tasa por segundo",
  "form.unitPerDay": "/día",
  "form.unitPerSecond": "/s",
  "form.amountsNote":
    "Los importes están en la unidad más pequeña ({decimals, number} decimales para {code}). La interfaz comprueba primero la autorización del token y solo pide a Freighter que apruebe el depósito cuando falta: espera una o dos firmas.",
  "form.policyHeading": "Límites de política activos:",
  "form.policyMinDeposit": "Depósito mínimo",
  "form.policyMinDuration": "Duración mínima",
  "form.policyMaxDuration": "Duración máxima",
  "form.policyMinRate": "Tasa mínima",
  "form.policyMaxRate": "Tasa máxima",
  "form.policyDepositLow": "El depósito está por debajo del límite de política de {min} unidades.",
  "form.policyDurationLow": "La duración ({actual, number}s) está por debajo del mínimo de política de {min, number}s.",
  "form.policyDurationHigh": "La duración ({actual, number}s) supera el máximo de política de {max, number}s.",
  "form.policyRateLow": "La tasa de acumulación ({rate}/s) está por debajo del mínimo de política de {min}/s.",
  "form.policyRateHigh": "La tasa de acumulación ({rate}/s) supera el máximo de política de {max}/s.",
  "form.amountEmpty": "Introduce un importe.",
  "form.amountNegative": "El importe debe ser mayor que cero.",
  "form.amountAmbiguous":
    "Los separadores de «{input}» son ambiguos. Usa {group} entre grupos de tres dígitos y {decimal} como máximo una vez.",
  "form.amountGroupedOnly":
    "Usa solo dígitos, opcionalmente con {separator} como separador de miles.",
  "form.amountTooPrecise":
    "Este token tiene como máximo {decimals, number} decimales: el importe que escribiste tendría que redondearse.",
  "form.amountInvalid": "Ese importe no se puede leer.",

  "form.recipientRequired": "Introduce una dirección de beneficiario.",
  "form.recipientInvalid":
    "Introduce una dirección de Stellar válida (G… o C… con una suma de comprobación válida).",
  "form.multisigSender":
    "Envías desde una multifirma {threshold} de {signers}: crear, recargar y cancelar este stream necesitan {threshold} aprobaciones cada uno.",
  "form.multisigRecipient":
    "El beneficiario es una multifirma {threshold} de {signers}: cada retiro necesita {threshold} aprobaciones.",
  "form.multisigCancel":
    "{count, plural, one {Cualquier firmante puede cancelar sus streams.} other {Cualesquiera # firmantes pueden cancelar sus streams.}}",
  "form.contractRecipient":
    "El beneficiario es un contrato. Asegúrate de que pueda autorizar retiros (por ejemplo, una multifirma o una billetera inteligente).",
  "form.tokenRequired": "Introduce un ID de contrato de token.",
  "form.tokenInvalid":
    "Introduce un ID de contrato de token válido (C… con una suma de comprobación válida).",
  "form.durationInvalid":
    "Introduce una duración en días mayor que cero (hasta 36.500 días).",
  "form.durationTooLong":
    "La duración supera el máximo del protocolo de {max, number} segundos.",
  "form.depositTooSmallForDuration":
    "El depósito es demasiado pequeño para esta duración: se necesitan al menos {min} para que el stream acumule.",
  "form.depositTooLarge":
    "El depósito es demasiado grande para esta duración: reduce el depósito o acorta la duración.",
  "form.depositTransferFailed":
    "No se pudo tomar el depósito: comprueba tu saldo y la autorización del token para el depósito más la comisión.",
  "form.recipientPayoutFailed":
    "No se pudo pagar al beneficiario: comprueba que la dirección tenga una trustline válida y esté autorizada.",
  "form.assetNotAllowed":
    "Este token no está en la lista de permitidos de la política de gobernanza.",
  "form.batchEmpty": "Añade al menos una fila del CSV.",
  "form.batchTooLarge": "El lote tiene demasiadas filas (máximo {max, number}).",
  "form.batchRowIssue": "Fila {row, number}: {detail}",

  "notFound.notFound": "No encontrado",
  "notFound.badRequest": "Problema en la solicitud",
  "notFound.stream.title": "Stream no encontrado",
  "notFound.stream.lookedFor": "Hemos buscado el ID del stream en esta URL.",
  "notFound.stream.why":
    "No existe ningún stream con ese ID en esta red. Puede que nunca se haya creado o que el enlace esté incompleto.",
  "notFound.stream.next":
    "Comprueba el ID del stream o vuelve al panel y ábrelo desde tu lista de streams.",
  "notFound.stream.malformedTitle": "ID de stream no válido",
  "notFound.stream.malformedBody":
    "«{id}» no es un ID de stream válido. Los ID de stream son números enteros.",
  "notFound.address.title": "Dirección no encontrada",
  "notFound.address.lookedFor": "Hemos buscado la dirección de Stellar en esta URL.",
  "notFound.address.why":
    "Esta dirección no ha creado ni recibido ningún stream de pagos en esta red.",
  "notFound.address.next":
    "Comprueba si hay errores en la dirección o empieza desde el panel y abre tus propios streams.",
  "notFound.address.malformedTitle": "Dirección no válida",
  "notFound.address.malformedBody":
    "«{address}» no es una dirección de Stellar válida. Debe ser una clave pública de 56 caracteres que empiece por G.",
  "notFound.pay.title": "Enlace de pago no encontrado",
  "notFound.pay.lookedFor": "Hemos buscado la referencia de pago en este enlace.",
  "notFound.pay.why":
    "Este enlace es desconocido. Puede que se haya escrito mal o esté truncado.",
  "notFound.pay.next":
    "Pide al pagador que vuelva a enviarte el enlace o abre el panel.",
  "notFound.pay.malformedTitle": "Enlace de pago no válido",
  "notFound.pay.malformedBody": "Este enlace de pago está mal formado o dañado.",

  "share.heading": "Comparte este enlace de pago",
  "share.body":
    "Escanea el código QR o copia el enlace. La referencia se genera en tu navegador y nunca se envía a terceros.",
  "share.qrLabel": "Código QR de este enlace de pago",
  "share.copy": "Copiar enlace",
  "share.copyLabel": "Copiar el enlace de pago al portapapeles",
  "share.copied": "Enlace de pago copiado al portapapeles.",
  "share.copiedButton": "¡Copiado!",
  "share.copyFailed":
    "No se pudo copiar el enlace. Selecciónalo y cópialo manualmente.",

  "timeline.title": "Historial del stream",
  "timeline.ledgerTime": "Hora del ledger {time}",
  "timeline.snapshotTime": "Instantánea leída a las {time} (hora local, no hora del ledger)",
  "timeline.freshnessUnknown": "Actualidad del indexador desconocida: no se pudo verificar cuánto va atrasado este historial respecto a la punta de la cadena.",
  "timeline.truncated": "El historial no se pudo cargar por completo; se muestran los eventos cargados hasta ahora. Pueden faltar eventos recientes.",
  "timeline.stale": "El indexador va atrasado: historial hasta el ledger {ledger}. Pueden faltar eventos recientes.",
  "timeline.unavailable": "El historial del indexador no está disponible. Se muestra una instantánea directa del contrato, sin historial.",
  "timeline.fallbackSnapshot": "Instantánea del contrato (indexador no disponible)",
  "timeline.empty": "Aún no hay eventos para este stream.",
  "timeline.totals": "Retirado {withdrawn} · Reclamable {claimable} · Reembolsable {refundable}",
  "timeline.snapshotTotals": "Depósito {deposit} · Retirado {withdrawn} · Reclamable y reembolsable desconocidos sin historial del indexador",
  "timeline.segment": "Acumulado {amount} en {seconds, number}s de streaming activo",
  "timeline.tx": "Transacción",
  "timeline.page": "Página {page, number} de {pages, number}",
  "timeline.previous": "Anterior",
  "timeline.next": "Siguiente",
  "timeline.kind": "{kind, select, created {Stream creado} topped_up {Recarga} withdrawn {Retiro} paused {Pausado} resumed {Reanudado} rate_change_proposed {Cambio de tasa propuesto} rate_change_accepted {Cambio de tasa aceptado} transfer {Transferencia} dispute {Disputa} cancelled {Stream cancelado} depleted {Stream agotado} swept {Stream barrido} snapshot {Instantánea del contrato} other {Evento}}",
};
