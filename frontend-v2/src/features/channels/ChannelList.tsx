import { AlertTriangle } from 'lucide-react';
import { getLocale, getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';

import {
  OAUTH_PLATFORMS,
  type Channel,
  type ChannelType,
  type VoiceChannel,
} from '@/api/contracts/channels';
import { UserText } from '@/design-system/primitives/text/UserText';

import styles from './Channels.module.css';
import { ChannelTile } from './ChannelTile';
import { ConnectableRow } from './ConnectableRow';
import { DeleteChannel } from './DeleteChannel';
import { DisconnectChannel } from './DisconnectChannel';
import { ChannelHandlerPicker } from './ChannelHandlerPicker';
import { ChannelHandoverPicker } from './ChannelHandoverPicker';
import { RelevanceFilterSwitch } from './RelevanceFilterSwitch';
import { ReconnectChannel } from './ReconnectChannel';
import {
  buildChannelRows,
  canDelete,
  canDisconnect,
  hasEmailTemplate,
  isTroubled,
  needsReconnect,
  type ChannelRow,
  type ConnectedRow,
  type WidgetRow,
} from './rows';
import { inboxRelevanceOn } from '@/api/client/inbox-relevance';
import { channelName } from '@/api/contracts/inbox';
import type { ChannelErrorReason } from '@/api/contracts/platform-errors';
import {
  WIDGET_CHANNELS,
  WIDGET_PATH,
  isLive,
  type WidgetInstall,
} from '@/api/contracts/website-widget';
import { UnavailableStatus } from '@/design-system/primitives/unavailable/Unavailable';
import rowLink from '@/design-system/styles/row-link.module.css';
import { Link } from '@/i18n/navigation';
import { SupportRefused } from '@/features/support/SupportRefused';

/**
 * *"Each channel shows its identity and its real volume, so the list doubles
 * as a health check."*
 *
 * A server component: the whole list is read-only, and `GET /api/channels`
 * carries a `platformMeta` blob that has no business in a browser payload even
 * though the contract already strips it.
 *
 * The volume number is the reason this is a health check rather than a
 * settings list - so when it could not be loaded the row says nothing rather
 * than showing a zero. "No conversations" and "we could not ask" are different
 * facts and only one of them is reassuring.
 */
export async function ChannelList({
  channels,
  voice,
  voiceOffered,
  windowDays,
  providers = null,
  install = null,
  members = null,
}: {
  readonly channels: readonly Channel[];
  readonly voice: readonly VoiceChannel[];
  readonly voiceOffered: boolean;
  readonly windowDays: number;
  /** Which OAuth providers are set up (`/api/channels/config`); `null` when unread. */
  readonly providers?: Readonly<Record<string, boolean>> | null;
  /** Where the Website widget is installed; `null` when unread. */
  readonly install?: WidgetInstall | null;
  /** Active members, for "who handles this channel"; `null` when unread. */
  readonly members?: readonly { readonly id: string; readonly name: string }[] | null;
}) {
  const t = await getTranslations('channels');
  // The platform's error in the reader's words - never its raw English.
  const tp = await getTranslations('common.platformError');
  const errorWords = (reason: ChannelErrorReason | null) => (reason ? tp(reason) : null);
  const locale = await getLocale();
  const rows = buildChannelRows(channels, voice, voiceOffered, locale);
  // The widget row names the number "Continue on WhatsApp" uses: a WhatsApp account of this list.
  const whatsappName = (id: string): string | null => {
    const account = channels.find((c) => c.id === id && c.channel === 'WHATSAPP');
    return account ? (account.displayName ?? account.externalId ?? null) : null;
  };
  const number = new Intl.NumberFormat(locale);
  /*
    The relevance filter's switch ON THE ROW: only where the row has no
    settings of its own (Instagram, Messenger). WhatsApp's is on each number
    in 13b, a mailbox's in its drawer. Dark while INBOX_RELEVANCE is off.
  */
  const relevance = inboxRelevanceOn();
  const rowSwitch = (row: ConnectedRow): row is ConnectedRow & { relevanceFilter: boolean } =>
    relevance &&
    row.relevanceFilter !== null &&
    row.channel !== 'WHATSAPP' &&
    !hasEmailTemplate(row);

  /**
   * The line under the name: identity, then the two numbers.
   *
   * "12 open now · 1,480 started in the last 30 days" - the snapshot for
   * triage and the window for health.
   *
   * The two are DIFFERENT MEASURES and the copy says so. One is open right
   * now, whatever it started; the other is what arrived in the window,
   * whatever its status. Captioning them as one measure at two zoom levels
   * would be wrong - a conversation running since August is in neither the
   * September window nor, if it closed, the open count.
   *
   * The window is NAMED, never called "this week" over a longer figure: a
   * number that silently changes meaning is worse than one that is wider than
   * you expected.
   */
  /*
    The address is the platform's value, not our copy: UserText isolates its
    direction and splits it at "@", so an edge that rewrites emails in the HTML
    (Cloudflare's obfuscation) cannot make the server's text differ from the
    client's (React #418 on dev, 2026-10-22).
  */
  const detail = (row: ConnectedRow): ReactNode => {
    const parts: string[] = [];
    if (row.openConversations != null) {
      parts.push(t('openNow', { count: row.openConversations }));
    }
    if (row.windowConversations != null) {
      parts.push(
        t('inWindow', { count: number.format(row.windowConversations), days: windowDays }),
      );
    }
    const counts = parts.join(' · ');
    if (!row.identity) return counts;
    return (
      <>
        <UserText>{row.identity}</UserText>
        {counts ? ` · ${counts}` : null}
      </>
    );
  };
  const troubledRows = rows
    .flatMap((row): readonly ChannelRow[] => (row.kind === 'widget' ? row.parts : [row]))
    .filter((row): row is ConnectedRow => row.kind === 'connected' && isTroubled(row));
  /** A widget part is named as the widget: there is no "Shopify live chat" any more. */
  const nameOf = (channel: ChannelType) =>
    (WIDGET_CHANNELS as readonly ChannelType[]).includes(channel)
      ? t('widgetRow.name')
      : (channelName(channel, t) ?? t('name.other'));

  return (
    <>
      {/*
        02's warning above the list: the channel that needs attention, in the
        platform's own words - one banner, the first that is troubled; the
        rest still say so on their rows.
      */}
      {troubledRows[0] ? (
        <section className={styles.banner} data-testid="channel-banner">
          <AlertTriangle className={styles.bannerIcon} size={18} aria-hidden="true" />
          <span className={styles.bannerText}>
            <span className={styles.bannerTitle}>
              {t('banner.title', { channel: nameOf(troubledRows[0].channel) })}
            </span>
            <span className={styles.bannerBody}>
              {errorWords(troubledRows[0].error) ??
                t(`status.${troubledRows[0].status}` as 'status.CONNECTED')}
            </span>
          </span>
          {troubledRows.length > 1 ? (
            <span className={styles.bannerMore}>
              {t('banner.more', { count: troubledRows.length - 1 })}
            </span>
          ) : null}
        </section>
      ) : null}
      <ul className={styles.list} data-testid="channel-list" data-tour="channels-list">
        {rows.map((row) => {
          if (row.kind === 'widget') {
            return (
              <WidgetListRow
                key="widget"
                row={row}
                whatsappName={whatsappName}
                errorWords={errorWords}
                install={install}
                t={t}
                number={number}
                windowDays={windowDays}
              />
            );
          }
          if (row.kind === 'connectable') {
            // The one interactive row, and the only client component here.
            return (
              <ConnectableRow
                key={`connectable:${row.channel}`}
                channel={row.channel}
                notSetUp={notSetUp(row.channel, providers)}
              />
            );
          }

          const troubled = isTroubled(row);
          /*
            WhatsApp's whole row opens its Settings. A row whose action is
            Disconnect stays as it is: a click anywhere on a row must never
            start taking a channel down.
          */
          const opens = row.channel === 'WHATSAPP';
          return (
            <li
              key={row.id}
              className={[styles.row, opens ? rowLink.row : ''].join(' ').trim()}
              data-testid={`channel-${row.id}`}
              data-kind="connected"
              data-troubled={troubled ? 'yes' : 'no'}
            >
              <ChannelTile channel={row.channel} />
              <div className={styles.identity}>
                {/*
                ★★ THIS HAD NO FALLBACK AT ALL. A channel absent from
                `channels.json` rendered `name.TELEGRAM` - the KEY, not even the
                enum - because next-intl returns the key it could not resolve.
                The other nine sites at least degraded to the platform's word.
              */}
                <span className={styles.name}>
                  {channelName(row.channel, t) ?? t('name.other')}
                </span>
                <span className={styles.detail} data-testid={`channel-detail-${row.id}`}>
                  {detail(row)}
                </span>
                {/* Who handles it (Omer, 29.11): drawn only where the server says. */}
                {row.handler ? (
                  <span className={rowLink.above}>
                    <ChannelHandlerPicker
                      channelAccountId={row.id}
                      handler={row.handler}
                      members={members}
                    />
                  </span>
                ) : null}
                {/* What happens at a hand-over (Omer, 30.11): drawn only where the server says. */}
                {row.handover ? (
                  <span className={rowLink.above}>
                    <ChannelHandoverPicker channelAccountId={row.id} handover={row.handover} />
                  </span>
                ) : null}
              </div>

              <span
                className={[
                  styles.status,
                  troubled ? styles.statusTroubled : styles.statusGood,
                  // Above the row's link while it carries words on its `title`; a click still opens the row.
                  opens && row.error ? rowLink.tip : '',
                ]
                  .join(' ')
                  .trim()}
                data-testid={`channel-status-${row.id}`}
                // The platform's own words, on the state they explain; the banner
                // above tells the first of them out loud.
                title={errorWords(row.error) ?? undefined}
              >
                {/* A broken connection is not "Connected", in any colour. */}
                {troubled ? t('chipTrouble') : t(`status.${row.status}` as 'status.CONNECTED')}
              </span>

              {/* 02's "Settings" on the row: WhatsApp's numbers, health and repairs (13b). */}
              {opens ? (
                <Link
                  href={{ pathname: '/settings/channels', query: { panel: 'whatsapp' } }}
                  className={`${styles.settingsLink} ${rowLink.link}`}
                  data-testid={`channel-settings-${row.id}`}
                >
                  {t('rowSettings')}
                </Link>
              ) : row.channel === 'VOICE' ||
                hasEmailTemplate(row) ||
                canDisconnect(row) ||
                canDelete(row) ||
                rowSwitch(row) ? (
                /*
                  Disconnect, after a confirmation in the channel's name
                  (POST /api/channels/:id/disconnect; conversations are kept).
                  Reconnect beside it when messages cannot arrive.
                */
                <span className={styles.rowActions}>
                  {/* A phone line's call routing (Omer, 13.12): its own page. */}
                  {row.channel === 'VOICE' ? (
                    <Link
                      href={`/settings/channels/phone/${encodeURIComponent(row.id)}`}
                      className={styles.settingsLink}
                      data-testid={`channel-routing-${row.id}`}
                    >
                      {t('phoneLine.title')}
                    </Link>
                  ) : null}
                  {/* A mailbox's own template (`?panel=email`). */}
                  {hasEmailTemplate(row) ? (
                    <Link
                      href={{
                        pathname: '/settings/channels',
                        query: { panel: 'email', id: row.id },
                      }}
                      className={styles.settingsLink}
                      data-testid={`channel-settings-${row.id}`}
                    >
                      {t('rowSettings')}
                    </Link>
                  ) : null}
                  {rowSwitch(row) ? (
                    <RelevanceFilterSwitch
                      channelAccountId={row.id}
                      enabled={row.relevanceFilter}
                      layout="inline"
                    />
                  ) : null}
                  {needsReconnect(row) ? (
                    <ReconnectChannel
                      id={row.id}
                      channel={row.channel}
                      name={channelName(row.channel, t) ?? t('name.other')}
                    />
                  ) : null}
                  {canDisconnect(row) ? (
                    <SupportRefused kind="delete">
                      <DisconnectChannel
                        id={row.id}
                        name={channelName(row.channel, t) ?? t('name.other')}
                        identity={row.identity}
                      />
                    </SupportRefused>
                  ) : null}
                  {canDelete(row) ? (
                    <SupportRefused kind="delete">
                      <DeleteChannel
                        id={row.id}
                        name={channelName(row.channel, t) ?? t('name.other')}
                        identity={row.identity}
                      />
                    </SupportRefused>
                  ) : null}
                </span>
              ) : (
                /*
                  Nothing to set (checked 2026-10-08): the platform's only
                  channel settings are WhatsApp's numbers and the web chat's
                  widget (and, since 2026-10-22, each mailbox's template) - for Instagram, Messenger and the rest it has
                  connect, disconnect and a status read, no setting. A status,
                  saying so - never a panel of things that write nowhere.
                */
                <UnavailableStatus
                  tag={t('rowSettingsNone.tag')}
                  why={t('rowSettingsNone.why')}
                  testid={`channel-settings-${row.id}`}
                />
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** "Continue on WhatsApp: <number>", ": on" when its number is not named here, or ": off". */
function webchatWhatsappLine(
  wa: { readonly enabled: boolean; readonly channelAccountId: string | null },
  whatsappName: (id: string) => string | null,
  t: Awaited<ReturnType<typeof getTranslations<'channels'>>>,
): ReactNode {
  if (!wa.enabled) return t('widgetRow.whatsappOff');
  const name = wa.channelAccountId ? whatsappName(wa.channelAccountId) : null;
  return name
    ? t.rich('widgetRow.whatsappNumber', {
        number: name,
        n: (chunks) => <UserText>{chunks}</UserText>,
      })
    : t('widgetRow.whatsappOn');
}

/**
 * The Website widget's one row: where it is installed, how much it carries,
 * and whether it is live - the installs' to say. Unread installs fall back to
 * the accounts' own status; a troubled account is "Needs attention" in its
 * platform's words, as any row.
 */
function WidgetListRow({
  row,
  whatsappName,
  errorWords,
  install,
  t,
  number,
  windowDays,
}: {
  readonly row: WidgetRow;
  /** A WhatsApp account's name by id, from this list; `null` when it is not listed. */
  readonly whatsappName: (id: string) => string | null;
  readonly install: WidgetInstall | null;
  readonly t: Awaited<ReturnType<typeof getTranslations<'channels'>>>;
  readonly errorWords: (reason: ChannelErrorReason | null) => string | null;
  readonly number: Intl.NumberFormat;
  readonly windowDays: number;
}) {
  const troubled = row.parts.find(isTroubled) ?? null;
  const webchat = row.parts.find((part) => part.channel === 'WEBCHAT') ?? null;
  const sum = (pick: (part: ConnectedRow) => number | null) => {
    const known = row.parts.map(pick).filter((n): n is number => n != null);
    return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
  };
  const open = sum((part) => part.openConversations);
  const started = sum((part) => part.windowConversations);
  /*
    Where it runs: each shop by its domain, then the site the code was last
    seen on - both the installs' to say. Never the accounts' names: dev's
    Shopify account is called "Shopify Live Chat", the product that is gone.
  */
  const places = [
    ...(install?.shopify.map((shop) => shop.shopDomain) ?? []),
    install?.code?.lastHost ?? null,
  ].filter((place): place is string => Boolean(place));
  const detail =
    row.parts.length === 0
      ? t('widgetRow.nowhere')
      : [
          ...places,
          ...(open != null ? [t('openNow', { count: open })] : []),
          ...(started != null
            ? [t('inWindow', { count: number.format(started), days: windowDays })]
            : []),
        ].join(' · ');
  const live = row.parts.length === 0 ? false : install ? isLive(install) : null;
  return (
    <li
      // The whole row opens the widget's settings.
      className={`${styles.row} ${rowLink.row}`}
      data-testid="channel-widget"
      data-tour="channels-website"
      data-kind="widget"
      data-troubled={troubled ? 'yes' : 'no'}
    >
      <ChannelTile channel="WEBCHAT" />
      <div className={styles.identity}>
        <span className={styles.name}>{t('widgetRow.name')}</span>
        <span className={styles.detail} data-testid="channel-detail-widget">
          {detail}
        </span>
        {/*
          What happens at a hand-over (Omer, 30.11): the widget's own web chat
          account carries it (Backend mirrors it to the widget's
          allowHumanHandoff), and the widget's settings send owners here for
          it. Drawn only where the server says.
        */}
        {webchat?.handover ? (
          <span className={rowLink.above}>
            <ChannelHandoverPicker channelAccountId={webchat.id} handover={webchat.handover} />
          </span>
        ) : null}
        {/*
          ★ "Continue on WhatsApp" (Omer, 09.12): set on the widget screen - its
          one store is the widget's ux.whatsapp - and shown here read-only, a
          link to where it is set. Drawn only where the server says.
        */}
        {webchat?.webchatWhatsapp ? (
          <Link
            href={`${WIDGET_PATH}?tab=behaviour`}
            className={`${styles.detail} ${rowLink.above}`}
            data-testid="channel-widget-whatsapp"
          >
            {webchatWhatsappLine(webchat.webchatWhatsapp, whatsappName, t)}
          </Link>
        ) : null}
      </div>
      <span
        className={[
          styles.status,
          // Not live yet is a step to take, not a fault: neither green nor alarmed.
          troubled ? styles.statusTroubled : live === false ? '' : styles.statusGood,
          // Above the row's link while it carries words on its `title`; a click still opens the row.
          troubled?.error ? rowLink.tip : '',
        ]
          .join(' ')
          .trim()}
        data-testid="channel-status-widget"
        title={errorWords(troubled?.error ?? null) ?? undefined}
      >
        {troubled
          ? t('chipTrouble')
          : live === null
            ? t(
                `status.${row.parts.some((p) => p.status === 'CONNECTED') ? 'CONNECTED' : (row.parts[0]?.status ?? 'PENDING')}` as 'status.CONNECTED',
              )
            : live
              ? t('webchat.live')
              : t('webchat.notLive')}
      </span>
      <Link
        href={WIDGET_PATH}
        className={`${styles.settingsLink} ${rowLink.link}`}
        data-testid="channel-settings-widget"
      >
        {t('rowSettings')}
      </Link>
    </li>
  );
}

/**
 * A provider whose app credentials are absent can never complete OAuth - drawn
 * "not set up" from the start, not a Connect that dead-ends. Unread: live.
 */
function notSetUp(
  channel: ChannelType,
  providers: Readonly<Record<string, boolean>> | null,
): boolean {
  const platform = (OAUTH_PLATFORMS as Partial<Record<ChannelType, string>>)[channel];
  return platform !== undefined && providers?.[platform] === false;
}
