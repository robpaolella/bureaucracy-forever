'use client';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, ChoiceGroup, Choice, FIELD_LABEL, Modal, ProgressTrack, Select, Tag, Toast, useToast, type ToastData } from '@/components/ui';
import { LOOT_LOAD } from '@/content/loot-admin';
import { cn } from '@/lib/cn';
import {
  applyLoadTable,
  fetchAtlasTable,
  fetchForeverTable,
  LOAD_TABLE_MESSAGES,
  loadAtlasRaids,
  loadForeverDungeons,
  previewLoadTable,
  readLoadFile,
  type AtlasRaidsResult,
  type LoadFile,
  type PreviewItem,
  type PreviewResult,
} from '@/lib/loot-load-client';
import { matchAtlasRaid } from '@/lib/loot-import';
import type { ItemSource } from '@/lib/loot-rules';
import { ItemLabel } from './ItemName';

type Ready = Extract<PreviewResult, { kind: 'preview' }>;
type Phase = 'source' | 'fetching' | 'preview' | 'stale';
type Mode = 'file' | 'atlas' | 'forever';

type Props = {
  open: boolean;
  onClose: () => void;
  templateId: string;
  templateName: string;
  onLoaded: () => void;
};

/**
 * The "Load table" window (design #203, version A): choose a file, fetch its items from
 * Wowhead, preview the merge, confirm. The behaviour lives in lib/loot-load-client; this is
 * the screens. The native dialog sits in the top layer, so it carries its own toast.
 */
export function LoadTableWindow({ open, onClose, templateId, templateName, onLoaded }: Props) {
  const pageToast = useToast();
  // `picked` is the chosen file; `loadFile` is what the current preview was made from, whichever source.
  const [picked, setPicked] = useState<LoadFile | null>(null);
  const [loadFile, setLoadFile] = useState<LoadFile | null>(null);
  const [mode, setMode] = useState<Mode>('file');
  // null until the server has answered; it also says whether production refuses AtlasLoot's items.
  const [atlas, setAtlas] = useState<AtlasRaidsResult | null>(null);
  const [raidKey, setRaidKey] = useState('');
  // foreverchanges.pro's dungeons, asked for when that source is first chosen (it is a slow outside site).
  const [forever, setForever] = useState<AtlasRaidsResult | null>(null);
  const [dungeonKey, setDungeonKey] = useState('');
  // A raid the server refused as missing; Preview waits until the raid or source changes.
  const [refusedKey, setRefusedKey] = useState<string | null>(null);
  // Replace is chosen on step 1; `loadReplace` is what the current preview was made with.
  const [replace, setReplace] = useState(false);
  const [loadReplace, setLoadReplace] = useState(false);
  const [source, setSource] = useState<ItemSource>('FOREVER');
  const [fileName, setFileName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  const [phase, setPhase] = useState<Phase>('source');
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [ready, setReady] = useState<Ready | null>(null);
  const [busy, setBusy] = useState<'apply' | 'retry' | 'table' | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);
  const dismiss = useCallback(() => setToast(null), []);
  // Each run gets a number; closing, Stop or a newer run makes an older answer stale.
  const run = useRef(0);
  // Numbered like `run`, for the dungeon list: closing the window makes a late answer stale.
  const foreverRun = useRef(0);
  const stopRequested = useRef(false);
  // Saving can't be called back, so the window stays open until its answer arrives.
  const applying = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  // The step last shown, so a change of step (not opening the window) moves focus into the new step.
  const shownStep = useRef<string | null>(null);

  function close() {
    if (applying.current) return;
    run.current++;
    stopRequested.current = true;
    setPicked(null);
    setLoadFile(null);
    setAtlas(null);
    setMode('file');
    setRaidKey('');
    foreverRun.current++;
    setForever(null);
    setDungeonKey('');
    setRefusedKey(null);
    setReplace(false);
    setLoadReplace(false);
    setFileName(null);
    setError(null);
    setStopped(false);
    setPhase('source');
    setReady(null);
    setBusy(null);
    setToast(null);
    onClose();
  }

  // Asked once per opening; the answer is the server's setting, not the officer's.
  useEffect(() => {
    if (!open) return;
    let current = true;
    void loadAtlasRaids().then((result) => {
      if (!current) return;
      setAtlas(result);
      if (result.kind === 'ready') setRaidKey(matchAtlasRaid(result.raids, templateName)?.key ?? '');
    });
    return () => { current = false; };
  }, [open, templateName]);

  /** A changed source or raid makes any table still downloading for the old choice stale. */
  function invalidateTable() {
    run.current++;
    setBusy((current) => (current === 'table' ? null : current));
    setRefusedKey(null);
  }

  function chooseMode(next: Mode) {
    invalidateTable();
    setMode(next);
    setError(null);
    setStopped(false);
    if (next === 'forever' && (forever === null || forever.kind === 'error')) {
      const id = ++foreverRun.current;
      setForever(null);
      void loadForeverDungeons().then((result) => {
        if (id !== foreverRun.current) return;
        setForever(result);
        if (result.kind === 'ready') setDungeonKey(matchAtlasRaid(result.raids, templateName)?.key ?? '');
      });
    }
  }

  async function chooseFile(file: File) {
    const id = ++run.current;
    setError(null);
    setStopped(false);
    setPicked(null);
    setFileName(file.name);
    const result = await readLoadFile(file);
    if (id !== run.current) return;
    if (result.ok) setPicked(result.value);
    else setError(result.error);
  }

  /** From step 1 (or stale): show fetching. A retry from the preview keeps the preview on screen. */
  async function startPreview(retry = false) {
    const id = ++run.current;
    stopRequested.current = false;
    setError(null);
    setStopped(false);
    setToast(null);
    let current = loadFile;
    let itemSource = source;
    let replacing = loadReplace;
    if (!retry) {
      if (mode !== 'file') {
        // A fresh read each time, so Preview again after a stale table sees the source as it is now.
        const key = mode === 'atlas' ? raidKey : dungeonKey;
        if (!key) return;
        setBusy('table');
        const table = await (mode === 'atlas' ? fetchAtlasTable(key) : fetchForeverTable(key));
        if (id !== run.current) return;
        setBusy(null);
        if (table.kind === 'error') {
          setError(table.error);
          setPhase('source'); // from the stale screen, which never shows the error
          if (table.missing) setRefusedKey(key);
          return;
        }
        current = table.value;
        itemSource = table.source;
      } else {
        current = picked;
        itemSource = 'FOREVER';
      }
      if (!current) return;
      replacing = replace;
      setLoadFile(current);
      setSource(itemSource);
      setLoadReplace(replace);
    }
    if (!current) return;
    if (retry) setBusy('retry');
    else {
      setPhase('fetching');
      setProgress({ completed: 0, total: current.total });
    }
    const result = await previewLoadTable({
      templateId,
      loadFile: current,
      source: itemSource,
      replace: replacing,
      checkNames: mode === 'forever',
      stopped: () => stopRequested.current || id !== run.current,
      onProgress: (next) => id === run.current && setProgress(next),
    });
    if (id !== run.current || result.kind === 'stopped') return;
    setBusy(null);
    if (result.kind === 'error') {
      if (retry) setToast({ tone: 'stop', title: result.error });
      else {
        setPhase('source');
        setError(result.error);
      }
      return;
    }
    if (retry && ready && result.failed.length > 0 && sameIds(ready.failed, result.failed)) {
      setToast({ tone: 'ok', title: LOOT_LOAD.stillMissing(result.failed.length) });
    }
    setReady(result);
    setPhase('preview');
  }

  /** Back to step 1 at once; the batch in flight finishes on the server and its items stay cached. */
  function stop() {
    run.current++;
    stopRequested.current = true;
    setPhase('source');
    setStopped(true);
  }

  async function apply() {
    if (!loadFile || !ready) return;
    if (applying.current) return;
    applying.current = true;
    setBusy('apply');
    setToast(null);
    const result = await applyLoadTable({ templateId, loadFile, token: ready.preview.token, source, replace: loadReplace });
    applying.current = false;
    setBusy(null);
    if (result.kind === 'success') {
      const name = loadFile.name;
      close();
      pageToast({ tone: 'ok', title: LOOT_LOAD.loaded(name, result.added, result.removed) });
      onLoaded();
    } else if (result.kind === 'stale') setPhase('stale');
    // A server sentence can't be fixed by sending the same thing again, so it has no Retry.
    else if (result.kind === 'error') setToast({ tone: 'stop', title: result.error });
    else setToast({ tone: 'stop', title: LOAD_TABLE_MESSAGES.SAVE_FAILED, action: { label: LOOT_LOAD.retry, onClick: () => void apply() } });
  }

  const nothing = phase === 'preview' && ready?.nothingToChange;
  const step = `${phase}${nothing ? '-nothing' : ''}${stopped ? '-stopped' : ''}`;
  useEffect(() => {
    if (!open) {
      shownStep.current = null;
      return;
    }
    // The button that had focus may have left with the old step; the dialog would drop focus to the page.
    if (shownStep.current !== null && shownStep.current !== step) {
      body.current?.closest('dialog')?.querySelector<HTMLElement>('[data-step-focus]')?.focus();
    }
    shownStep.current = step;
  }, [open, step]);
  const actions = phase === 'fetching' ? (
    <Foot note={LOOT_LOAD.reading(loadFile?.name ?? '')}>
      <Button variant="secondary" data-step-focus onClick={stop}>{LOOT_LOAD.stop}</Button>
    </Foot>
  ) : nothing ? (
    <Foot><Button onClick={close}>{LOOT_LOAD.close}</Button></Foot>
  ) : phase === 'stale' ? (
    <Foot note={LOOT_LOAD.from(loadFile?.name ?? '', loadReplace)}>
      <Button variant="ghost" onClick={close}>{LOOT_LOAD.cancel}</Button>
      <Button onClick={() => void startPreview()}>{LOOT_LOAD.previewAgain}</Button>
    </Foot>
  ) : phase === 'preview' && ready ? (
    <Foot note={LOOT_LOAD.from(loadFile?.name ?? '', loadReplace)}>
      <Button variant="ghost" disabled={busy !== null} onClick={() => setPhase('source')}>{LOOT_LOAD.back}</Button>
      <Button variant={removing(ready) ? 'danger' : 'primary'} loading={busy === 'apply'} disabled={busy === 'retry'} onClick={() => void apply()}>
        {removing(ready) ? LOOT_LOAD.loadAndRemove(ready.preview.removed, ready.preview.removedBosses) : LOOT_LOAD.load(ready.preview.added)}
      </Button>
    </Foot>
  ) : (
    <Foot note={LOOT_LOAD.confirmHint}>
      <Button variant="ghost" onClick={close}>{LOOT_LOAD.cancel}</Button>
      <Button loading={busy === 'table'} disabled={mode === 'atlas' ? !raidKey || raidKey === refusedKey || atlas?.kind !== 'ready' : mode === 'forever' ? !dungeonKey || dungeonKey === refusedKey || forever?.kind !== 'ready' : !picked} onClick={() => void startPreview()}>{LOOT_LOAD.preview}</Button>
    </Foot>
  );

  return (
    <Modal
      open={open}
      onClose={close}
      title={LOOT_LOAD.title}
      wide
      eyebrow={<span className="font-eyebrow text-[11px] font-semibold uppercase tracking-[0.28em] text-sand">{templateName}</span>}
      actions={actions}
    >
      <div ref={body}>
      {phase === 'fetching' ? (
        <Fetching {...progress} />
      ) : nothing && ready && loadFile ? (
        <div className="flex flex-col gap-4">
          {/* Robert, 2026-10-08: ids still missing keep their box and Try again above "Nothing to change". */}
          <NotFound ready={ready} loadFile={loadFile} busy={busy} onRetry={() => void startPreview(true)} />
          <ImportNotes notes={loadFile.notes} focus />
          <BossNames check={ready.bossCheck} />
          <div role="status" tabIndex={-1} data-step-focus className="flex flex-col gap-1.5 rounded-card border border-dashed border-line-strong p-5 text-center outline-none">
            <strong className="font-display text-xl font-medium text-fg">{LOOT_LOAD.nothingTitle}</strong>
            <span>{LOOT_LOAD.nothingBody}</span>
          </div>
        </div>
      ) : (phase === 'preview' || phase === 'stale') && ready && loadFile ? (
        <PreviewView ready={ready} loadFile={loadFile} replace={loadReplace} stale={phase === 'stale'} busy={busy} onRetry={() => void startPreview(true)} />
      ) : (
        <SourceStep
          fileName={fileName}
          error={error}
          stopped={stopped}
          onChoose={chooseFile}
          mode={mode}
          onMode={chooseMode}
          atlas={atlas}
          raidKey={raidKey}
          onRaid={(key) => { invalidateTable(); setRaidKey(key); setError(null); }}
          forever={forever}
          dungeonKey={dungeonKey}
          onDungeon={(key) => { invalidateTable(); setDungeonKey(key); setError(null); }}
          templateName={templateName}
          replace={replace}
          onReplace={setReplace}
          locked={busy === 'table'}
        />
      )}
      </div>
      <Toast toast={toast} onDismiss={dismiss} />
    </Modal>
  );
}

/** The window's foot: a note on the left, buttons on the right; on phones full-width buttons, the real action on top. */
function Foot({ note, children }: { note?: string; children: ReactNode }) {
  return (
    <div className="flex w-full flex-col-reverse gap-2.5 sm:flex-row sm:items-center sm:justify-end max-sm:[&>button]:w-full">
      {note && <span className="text-center text-[13px] text-fg-3 sm:mr-auto sm:text-left">{note}</span>}
      {children}
    </div>
  );
}

type SourceStepProps = {
  fileName: string | null; error: string | null; stopped: boolean; onChoose: (file: File) => void;
  mode: Mode; onMode: (mode: Mode) => void; atlas: AtlasRaidsResult | null; raidKey: string; onRaid: (key: string) => void; templateName: string;
  forever: AtlasRaidsResult | null; dungeonKey: string; onDungeon: (key: string) => void;
  replace: boolean; onReplace: (replace: boolean) => void;
  /** An AtlasLoot table is downloading for the current choices; they stay as they were when Preview was pressed. */
  locked: boolean;
};

function SourceStep({ fileName, error, stopped, onChoose, mode, onMode, atlas, raidKey, onRaid, forever, dungeonKey, onDungeon, templateName, replace, onReplace, locked }: SourceStepProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col gap-[22px]">
      {stopped && (
        <div role="status" className="flex flex-col gap-1.5 rounded-card border border-teal-line bg-teal-wash px-3.5 py-3 text-teal-text">
          <strong className="font-semibold text-fg">{LOOT_LOAD.stoppedTitle}</strong>
          <span>{LOOT_LOAD.stoppedBody}</span>
        </div>
      )}
      <ChoiceGroup legend={LOOT_LOAD.sourceLabel} row hint={atlas?.kind === 'off' ? LOOT_LOAD.atlasOff : undefined}>
        <Choice card type="radio" name="load-source" value="file" label={LOOT_LOAD.sourceFile} checked={mode === 'file'} onChange={() => onMode('file')} />
        <Choice
          card
          type="radio"
          name="load-source"
          value="atlas"
          label={LOOT_LOAD.sourceAtlas}
          checked={mode === 'atlas'}
          disabled={atlas === null || atlas.kind === 'off'}
          onChange={() => onMode('atlas')}
          className={atlas?.kind === 'off' ? 'cursor-not-allowed border-line bg-ink-800 text-fg-3' : undefined}
        />
        <Choice card type="radio" name="load-source" value="forever" label={LOOT_LOAD.sourceForever} checked={mode === 'forever'} onChange={() => onMode('forever')} />
      </ChoiceGroup>
      {mode === 'atlas' ? (
        <AtlasRaid atlas={atlas} raidKey={raidKey} onRaid={onRaid} error={error} templateName={templateName} />
      ) : mode === 'forever' ? (
        <AtlasRaid
          atlas={forever}
          raidKey={dungeonKey}
          onRaid={onDungeon}
          error={error}
          templateName={templateName}
          copy={{ label: LOOT_LOAD.dungeonLabel, placeholder: LOOT_LOAD.dungeonPlaceholder, loading: LOOT_LOAD.dungeonsLoading, hint: LOOT_LOAD.dungeonHint, missing: LOOT_LOAD.dungeonMissing }}
        />
      ) : (
      <div>
        <span id={`${id}-label`} className={cn(FIELD_LABEL, 'mb-2 block')}>{LOOT_LOAD.fileLabel}</span>
        {/* The whole field is the button's target: the drawn button alone is under 44px. */}
        <div className={cn('relative flex min-h-[46px] items-center gap-3 rounded-control border px-1.5 text-[15px] text-fg', error ? 'border-stop bg-stop-wash' : 'border-line-strong bg-ink-700')}>
          <button
            type="button"
            data-step-focus
            onClick={() => input.current?.click()}
            aria-describedby={`${id}-label ${id}-name ${id}-note`}
            className="min-h-[34px] shrink-0 rounded-control border border-line-strong bg-ink-800 px-3 text-[13px] font-semibold text-fg after:absolute after:inset-0"
          >
            {LOOT_LOAD.chooseFile}
          </button>
          <span id={`${id}-name`} className={cn('min-w-0 truncate', !fileName && 'text-fg-3')}>{fileName ?? LOOT_LOAD.noFile}</span>
        </div>
        <input
          ref={input}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Cleared so choosing the same file again (after fixing it) still reads it.
            event.target.value = '';
            if (file) onChoose(file);
          }}
        />
        {/* A fresh element for the error, so screen readers announce it. */}
        {error ? (
          <span key="error" id={`${id}-note`} role="alert" className="mt-2 block text-xs text-stop">{error}</span>
        ) : (
          <span key="hint" id={`${id}-note`} className="mt-2 block text-xs text-fg-3">{LOOT_LOAD.fileHint}</span>
        )}
      </div>
      )}
      <Choice
        type="checkbox"
        checked={replace}
        disabled={locked}
        onChange={(event) => onReplace(event.target.checked)}
        label={<>{LOOT_LOAD.replaceLabel}<small className="block text-xs text-fg-3">{LOOT_LOAD.replaceHint}</small></>}
      />
    </div>
  );
}

const RAID_COPY = { label: LOOT_LOAD.raidLabel, placeholder: LOOT_LOAD.raidPlaceholder, loading: LOOT_LOAD.raidsLoading, hint: LOOT_LOAD.raidHint, missing: LOOT_LOAD.raidMissing };

/** The choice of one raid (AtlasLoot) or dungeon (foreverchanges.pro) to load. */
function AtlasRaid({ atlas, raidKey, onRaid, error, templateName, copy = RAID_COPY }: { atlas: AtlasRaidsResult | null; raidKey: string; onRaid: (key: string) => void; error: string | null; templateName: string; copy?: typeof RAID_COPY }) {
  const raids = atlas?.kind === 'ready' ? atlas.raids : [];
  // No raid chosen once the list is here means nothing matched the tier's name.
  const message = atlas?.kind === 'error' ? atlas.error : atlas?.kind === 'ready' && !raidKey ? copy.missing(templateName) : error;
  return (
    <Select
      label={copy.label}
      value={raidKey}
      disabled={atlas?.kind !== 'ready'}
      onChange={(event) => onRaid(event.target.value)}
      options={[{ value: '', label: atlas === null ? copy.loading : copy.placeholder }, ...raids.map((raid) => ({ value: raid.key, label: raid.name }))]}
      hint={copy.hint}
      error={message ? <span role="alert">{message}</span> : undefined}
    />
  );
}

function Fetching({ completed, total }: { completed: number; total: number }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2.5 pb-1 pt-2">
      <strong id={id} className="text-[15px] font-semibold text-fg">
        {LOOT_LOAD.fetching} <span className="tabular">{LOOT_LOAD.fetchCount(completed, total)}</span>
      </strong>
      <ProgressTrack variant="fetch" value={completed} max={total} label={`${LOOT_LOAD.fetching} ${LOOT_LOAD.fetchCount(completed, total)}`} />
      <span>{LOOT_LOAD.timeLeft(total - completed)} {LOOT_LOAD.fetchingHint}</span>
    </div>
  );
}

function PreviewView({ ready, loadFile, replace, stale, busy, onRetry }: { ready: Ready; loadFile: LoadFile; replace: boolean; stale: boolean; busy: 'apply' | 'retry' | 'table' | null; onRetry: () => void }) {
  const { preview, items } = ready;
  const bosses = fileBosses(ready, loadFile);
  // Robert, 2026-10-08: a boss with nothing to add or report stays out of the list; the summary still counts it.
  const listed = bosses.filter((boss) => boss.isNew || boss.add.length > 0 || boss.notFound.length > 0);
  const views = new Map<number, PreviewItem>(items.map((item) => [item.id, item]));
  // A replace that removes nothing reads as a merge.
  const removals = replace && removing(ready) ? preview.bosses.filter((boss) => boss.remove.length > 0 || boss.kept.length > 0 || boss.absent !== null) : [];
  return (
    <div className="flex flex-col gap-4">
      {stale && (
        <div role="alert" tabIndex={-1} data-step-focus className="flex flex-col gap-1.5 rounded-card border border-warn-line bg-warn-wash px-3.5 py-3 text-fg outline-none">
          <strong className="font-semibold text-warn">{LOAD_TABLE_MESSAGES.STALE}</strong>
          <span>{LOAD_TABLE_MESSAGES.STALE_HINT}</span>
        </div>
      )}
      <ImportNotes notes={loadFile.notes} focus={!stale} />
      <p tabIndex={-1} data-step-focus={stale ? undefined : true} className="text-[15px] text-fg outline-none">
        {LOOT_LOAD.summaryAdds} <b className="font-semibold">{LOOT_LOAD.summaryItems(preview.added)}</b>
        {LOOT_LOAD.summaryRest(preview.newBosses, bosses.filter((boss) => !boss.isNew).length)}{' '}
        {removals.length > 0 ? <RemovesSummary preview={preview} /> : LOOT_LOAD.nothingRemoved}
      </p>
      <NotFound ready={ready} loadFile={loadFile} busy={busy} onRetry={onRetry} />
      <BossNames check={ready.bossCheck} />
      {removals.length > 0 && (
        <section>
          <h3 className={cn(FIELD_LABEL, 'border-b border-line pb-1.5')}>{LOOT_LOAD.removes}</h3>
          <div className="rounded-card border border-stop-line bg-ink-900 px-3.5">
            {removals.map((boss) => (
              <div key={boss.name} className="flex flex-col gap-1.5 border-t border-line py-3.5 first-of-type:border-t-0">
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                  <h4 className="font-display text-xl font-medium text-fg">{boss.name}</h4>
                  {boss.absent === 'remove' && <Tag className="self-center">{LOOT_LOAD.bossRemoved}</Tag>}
                  {boss.absent === 'keep' && <Tag className="self-center border-warn-line bg-warn-wash text-warn">{LOOT_LOAD.bossKept}</Tag>}
                  <span className="tabular text-[13px] text-fg-3">{LOOT_LOAD.removeCounts(boss.remove.length, boss.kept.length)}</span>
                </div>
                <ul className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  {boss.remove.map((id) => <RemoveRow key={id} id={id} item={views.get(id)} />)}
                  {boss.kept.map(({ id, has }) => <RemoveRow key={id} id={id} item={views.get(id)} kept={has} />)}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}
      {(listed.length > 0 || removals.length === 0) && <section>
        <h3 className={cn(FIELD_LABEL, 'border-b border-line pb-1.5')}>{LOOT_LOAD.adds}</h3>
        {listed.map((boss) => (
          <div key={boss.name} className="flex flex-col gap-1.5 border-t border-line py-3.5 first-of-type:border-t-0">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h4 className="font-display text-xl font-medium text-fg">{boss.name}</h4>
              {boss.isNew && <Tag className="self-center">{LOOT_LOAD.newBoss}</Tag>}
              {boss.isTrash && <Tag className="self-center">{LOOT_LOAD.trash}</Tag>}
              <span className="tabular text-[13px] text-fg-3">{LOOT_LOAD.counts(boss.add.length, boss.already.length, boss.notFound.length)}</span>
            </div>
            {boss.add.length > 0 && (
              <ul className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                {boss.add.map((id) => {
                  const item = views.get(id);
                  return (
                    <li key={id} className="flex min-h-[30px] min-w-0 items-center gap-2">
                      {item && <ItemLabel item={item} />}
                      <span className="tabular ml-auto pl-2 text-xs text-fg-3">#{id}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
      </section>}
    </div>
  );
}

function removing({ preview }: Ready) {
  return preview.removed + preview.removedBosses > 0;
}

function RemovesSummary({ preview }: { preview: Ready['preview'] }) {
  const { lead, rest } = LOOT_LOAD.removesSummary(preview.removed, preview.removedBosses, preview.kept);
  return <>Removes <b className="font-semibold">{lead}</b>{rest}</>;
}

/** A removed item is struck through; a protected one stays plain with its reason. */
function RemoveRow({ id, item, kept }: { id: number; item?: PreviewItem; kept?: 'awards' | 'reserves' }) {
  return (
    <li className="flex min-h-[30px] min-w-0 flex-wrap items-center gap-2 max-sm:py-1">
      {item && <ItemLabel item={item} className={kept ? undefined : 'line-through decoration-fg-3'} />}
      {kept && <Tag className="shrink-0 border-warn-line bg-warn-wash text-warn">{LOOT_LOAD.keptTag(kept)}</Tag>}
      <span className="tabular ml-auto pl-2 text-xs text-fg-3">#{id}</span>
    </li>
  );
}

/** The preview's bosses that are in the file, in the file's (kill) order; others on the table aren't part of this load. */
function fileBosses(ready: Ready, loadFile: LoadFile) {
  const byName = new Map(ready.preview.bosses.map((boss) => [boss.name, boss]));
  return loadFile.file.bosses.flatMap((boss) => byName.get(boss.name) ?? []);
}

function NotFound({ ready, loadFile, busy, onRetry }: { ready: Ready; loadFile: LoadFile; busy: 'apply' | 'retry' | 'table' | null; onRetry: () => void }) {
  if (ready.failed.length === 0) return null;
  const missing = fileBosses(ready, loadFile).filter((boss) => boss.notFound.length > 0);
  return (
    <div className="flex flex-col gap-1.5 rounded-card border border-warn-line bg-warn-wash px-3.5 py-3 text-fg">
      <strong className="font-semibold text-warn">{LOOT_LOAD.notFound(ready.failed.length)}</strong>
      <span>{LOOT_LOAD.notFoundHint}</span>
      {missing.map((boss) => (
        <span key={boss.name} className="tabular text-fg-2">{boss.name}: {boss.notFound.map((id) => `#${id}`).join(', ')}</span>
      ))}
      <span><Button variant="secondary" size="sm" loading={busy === 'retry'} disabled={busy === 'apply'} onClick={onRetry}>{LOOT_LOAD.tryAgain}</Button></span>
    </div>
  );
}

function ImportNotes({ notes, focus }: { notes?: string[]; focus?: boolean }) {
  if (!notes?.length) return null;
  return <div tabIndex={-1} data-step-focus={focus || undefined} className="flex flex-col gap-1.5 rounded-card border border-warn-line bg-warn-wash px-3.5 py-3 text-fg outline-none">{notes.map((note, index) => <span key={index}>{note}</span>)}</div>;
}

/** Warnings, not errors: the officer can still load, then rename with Edit boss. */
function BossNames({ check }: { check: Ready['bossCheck'] }) {
  if (!check) return null;
  if (check.kind === 'unchecked') return <p className="text-[13px] text-fg-3">{LOOT_LOAD.bossUnchecked[check.reason]}</p>;
  if (check.flagged.length === 0 && check.unmatched.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 rounded-card border border-warn-line bg-warn-wash px-3.5 py-3 text-fg">
      {check.flagged.map((name) => (
        <span key={name}><strong className="font-semibold text-warn">{name}</strong>: {LOOT_LOAD.bossFlag}</span>
      ))}
      {check.unmatched.length > 0 && <span className="text-fg-2">{LOOT_LOAD.bossUnmatched} {check.unmatched.join(', ')}</span>}
    </div>
  );
}

function sameIds(left: { id: number }[], right: { id: number }[]) {
  const ids = new Set(left.map((item) => item.id));
  return left.length === right.length && right.every((item) => ids.has(item.id));
}
