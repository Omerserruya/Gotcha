import { getTranslations } from 'next-intl/server';

import { isConnected, needsReconnect } from '@/api/contracts/integrations';
import { AvailableSystem } from '@/features/capabilities/AvailableSystem';
import { oauthFailure } from '@/features/capabilities/oauth';
import { DisconnectSystem } from '@/features/capabilities/DisconnectSystem';
import { OAuthLanding } from '@/features/capabilities/OAuthLanding';
import { ReconnectSystem } from '@/features/capabilities/ReconnectSystem';
import {
  ShopifyAwaitingGrant,
  ShopifyBillingVerify,
  ShopifyPendingGone,
} from '@/features/capabilities/ShopifyConnect';
import { CapabilityScreen } from '@/features/capabilities/CapabilityScreen';
import { IntegrationRail } from '@/features/capabilities/IntegrationRail';
import { selectSystem } from '@/features/capabilities/select-system';
import { SystemHead } from '@/features/capabilities/SystemHead';
import { ShopifyConnectorNote } from '@/features/capabilities/ShopifyConnectorNote';
import { MondayOrderStatus } from '@/features/capabilities/monday/MondayOrderStatus';
import { loadShopifyConnector } from '@/features/billing/load-connector';
import { connectorVerdict } from '@/api/contracts/shopify-connector';
import styles from '@/features/capabilities/Capabilities.module.css';
import {
  loadCapabilities,
  loadShopifyAvailability,
  loadShopifyClaim,
} from '@/features/capabilities/load-capabilities';
import { StudioSplit } from '@/features/studio/StudioSplit';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';
import { SupportRefused } from '@/features/support/SupportRefused';
import { CustomApiTools } from '@/features/agent-tools/CustomApiTools';
import { loadCustomApiTools, loadMcpServers } from '@/features/agent-tools/load-agent-tools';
import { McpIntro } from '@/features/agent-tools/McpIntro';
import { McpServerDetail } from '@/features/agent-tools/McpServerDetail';
import { OwnToolsRail } from '@/features/agent-tools/OwnToolsRail';
import { ownToolsView } from '@/features/agent-tools/own-tools-view';

/**
 * Studio · Capabilities - screen 10.
 *
 * ── NOT GROUPED BY RISK, AND THAT IS THE POINT ──
 * `riskGroup` arrives on every row and is **a regex over the tool's name**,
 * computed at response time, with `create_update` as its no-match fallback.
 * On this tenant `update_contact` lands in `sensitive_data` and `update_crm`
 * in `create_update` - **the same operation on the same data, separated
 * because one name contains the word "contact"**.
 *
 * Rendering that as a risk assessment would present a regex miss as a
 * judgement, so the screen groups by `category`, which is stored and real.
 *
 * ── AND WHAT IS ABSENT ──
 * **No usage or failure counts.** The only usage route reads `ToolExecution`,
 * which has zero rows here, and would report every tool as `"unknown"`
 * anyway because it selects the catalog name and never the denormalised
 * `toolName` added to survive a disconnect. The populated table,
 * `ToolExecutionRequest`, **has no route at all.**
 *
 * **No per-employee overrides** and **no limit-raise suggestions**; neither
 * has a source.
 *
 * **No numeric limits.** The design promises *"permission state and numeric
 * limits"*; no row carries one.
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{
    readonly system?: string;
    /** The way back from a provider (backend 381a5d1b). */
    readonly connected?: string;
    readonly error?: string;
    /** Shopify's way back with a store to claim (98676242). */
    readonly pending?: string;
    readonly reason?: string;
    /** Back from Shopify's plan page (backend bb4acc12): `billing=verify&shop=`. */
    readonly billing?: string;
    /** `awaiting_grant` after a private store's claim: a fixed marker, it only picks a sentence. */
    readonly claimed?: string;
    readonly shop?: string;
    /** A disconnect done here, and whether Shopify's storefront chat went off with it. */
    readonly disconnected?: string;
    readonly chat?: string;
    /** An MCP server just sent to GOTCHA's queue. */
    readonly sent?: string;
  }>;
} = {}) {
  const t = await getTranslations('capabilities');
  const [{ capabilities, usage, integrations }, mcpServers, customTools] = await Promise.all([
    loadCapabilities(),
    loadMcpServers(),
    loadCustomApiTools(),
  ]);
  const params = (await searchParams) ?? {};
  /*
    The business's own tools (MCP servers, Custom API) have their own rail
    section and detail; `custom_api` leaves the catalogue for it.
  */
  const own = ownToolsView(params.system, mcpServers);
  const catalogue = integrations?.filter((entry) => entry.slug !== 'custom_api') ?? null;
  const picked = selectSystem(
    own === null ? params.system : undefined,
    capabilities ?? [],
    catalogue ?? [],
  );
  const { integration: chosen, actions } = picked;
  const integration = own === null ? chosen : null;
  const selected = own === null ? picked.selected : (params.system ?? null);
  const onShopify = integration?.slug === 'shopify';
  const onMonday = integration?.slug === 'monday';
  /*
    The Shopify Connector's verdict - the Billing page's, from the same read -
    whenever Shopify is in the rail as connected, or open here. Its OAuth row
    alone is not "Connected" (split billing, review 132211).
  */
  const shopifyEntry = integrations?.find((entry) => entry.slug === 'shopify') ?? null;
  const wantsConnector = onShopify || (shopifyEntry !== null && isConnected(shopifyEntry));
  const [shopifyAvailability, shopifyPending, connectorSnapshot] = await Promise.all([
    // Unconnected - or back with an approval, whose banner may need the listing link.
    onShopify && (!isConnected(integration) || params.pending === '1')
      ? loadShopifyAvailability()
      : null,
    // The claim itself is the layout's prompt; here only "nothing to claim" is said.
    onShopify && params.pending === '1' ? loadShopifyClaim() : null,
    wantsConnector ? loadShopifyConnector() : null,
  ]);
  const shopifyVerdict = wantsConnector ? connectorVerdict(connectorSnapshot) : null;

  /*
    10, measured: 02's header - the title over a line that wraps at 720, no
    action - then the systems (290) beside the permissions (`26px 36px`).

    ★★ The rail and the permissions are SIBLINGS, never nested: both are
    async server components, and the structural test does not run a nested
    one. `StudioSplit` takes them as two props - still siblings.
  */
  return (
    <PageContainer
      layout="screen"
      headerPadEnd={22}
      flush
      narrowDescription
      title={t('title')}
      description={t('description')}
    >
      <StudioSplit
        label={t('rail.label')}
        listWidth="narrow"
        detailPad="wide"
        list={
          <IntegrationRail
            integrations={catalogue}
            capabilities={capabilities}
            selected={selected}
            shopify={shopifyVerdict}
            ownTools={
              <OwnToolsRail servers={mcpServers} customTools={customTools} selected={selected} />
            }
          />
        }
        detail={
          own !== null ? (
            own.kind === 'intro' ? (
              <McpIntro sent={params.sent === '1'} />
            ) : own.kind === 'server' ? (
              <McpServerDetail server={own.server} />
            ) : own.kind === 'custom' ? (
              customTools === null ? (
                <p data-testid="custom-api-unavailable">{t('ownTools.custom.unread')}</p>
              ) : (
                <CustomApiTools tools={customTools} />
              )
            ) : (
              <p data-testid="mcp-unavailable">
                {t(own.kind === 'unread' ? 'ownTools.mcp.unread' : 'ownTools.mcp.notFound')}
              </p>
            )
          ) : (
            <>
              {/* Always rendered, keyed by system: it holds the sentence after the URL is tidied. */}
              {integration ? (
                <OAuthLanding
                  key={integration.slug}
                  slug={integration.slug}
                  name={integration.name}
                  outcome={
                    params.disconnected === '1'
                      ? params.chat === 'off'
                        ? 'disconnected_chat_off'
                        : 'disconnected'
                      : params.connected === '1'
                        ? 'connected'
                        : oauthFailure(params.error)
                  }
                />
              ) : null}
              {onShopify && params.claimed === 'awaiting_grant' ? <ShopifyAwaitingGrant /> : null}
              {onShopify && params.billing === 'verify' ? (
                <ShopifyBillingVerify
                  shop={params.shop ?? null}
                  // Connected but not working (ERROR): the plan can't be checked until it is fixed.
                  needsReconnect={isConnected(integration)}
                />
              ) : null}
              {/*
              Back with `pending=1` and nothing to claim: said, with Connect again.
              A pending install is the layout's prompt (on every page, App Review 132211).
            */}
              {onShopify && params.pending === '1' && shopifyPending === null ? (
                <ShopifyPendingGone read helpUrl={shopifyAvailability?.helpUrl ?? null} />
              ) : null}
              {/* Connected and broken (ERROR): what that means, and the way back. */}
              {integration !== null && needsReconnect(integration) ? (
                <ReconnectSystem
                  integration={integration}
                  // The header carries the reason; without it, the card does.
                  showReason={capabilities === null || capabilities.length === 0}
                />
              ) : null}
              {integration !== null && !isConnected(integration) ? (
                <AvailableSystem
                  integration={integration}
                  connector={onShopify ? shopifyVerdict : null}
                  shopify={
                    shopifyAvailability
                      ? {
                          ...shopifyAvailability,
                          connectAllowed: shopifyVerdict?.connectAllowed ?? null,
                        }
                      : null
                  }
                />
              ) : capabilities === null ? (
                <p data-testid="capabilities-unavailable">{t('unavailable')}</p>
              ) : capabilities.length === 0 ? (
                <div className={styles.empty} data-testid="capabilities-empty">
                  <p className={styles.emptyLead}>{t('none')}</p>
                  <p className={styles.emptyBody}>{t('noneBody')}</p>
                </div>
              ) : (
                <>
                  <SystemHead
                    integration={integration}
                    capabilities={actions}
                    usage={usage}
                    // In the head, in view on arrival; a broken system has it on its Reconnect card.
                    disconnect={integration !== null && !needsReconnect(integration)}
                    connector={onShopify ? shopifyVerdict : null}
                  />
                  {onShopify && shopifyVerdict ? (
                    <ShopifyConnectorNote verdict={shopifyVerdict} />
                  ) : null}
                  {/* Order status from Monday (item A): between the head and the actions. */}
                  {onMonday && integration !== null && !needsReconnect(integration) ? (
                    <MondayOrderStatus connected={isConnected(integration)} />
                  ) : null}
                  <CapabilityScreen
                    capabilities={actions}
                    usage={usage}
                    integration={integration}
                  />
                </>
              )}
              {/*
              Monday with no head drawn: not connected (under its Connect card),
              or connected with no actions listed. A refused token is the
              Reconnect card's; the setup waits under it.
            */}
              {onMonday &&
              integration !== null &&
              !needsReconnect(integration) &&
              (!isConnected(integration) || capabilities === null || capabilities.length === 0) ? (
                <MondayOrderStatus connected={isConnected(integration)} />
              ) : null}
              {/*
              Connected, not broken, and no head drawn (no actions to list):
              here, which is near the top when nothing is listed. Otherwise
              the head or the Reconnect card carries it - never twice.
            */}
              {integration !== null &&
              isConnected(integration) &&
              !needsReconnect(integration) &&
              (capabilities === null || capabilities.length === 0) ? (
                <SupportRefused kind="delete">
                  <DisconnectSystem
                    slug={integration.slug}
                    name={integration.name}
                    pending={onShopify && shopifyVerdict?.kind === 'uninstall_pending'}
                  />
                </SupportRefused>
              ) : null}
            </>
          )
        }
      />
    </PageContainer>
  );
}

export const generateMetadata = pageMetadata('primary.studio');
