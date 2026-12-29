import * as React from "react"
import { cn } from "cn"
import { Command as CommandPrimitive, defaultFilter } from "cmdk"
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, MinusIcon, SearchIcon } from "lucide-react"
import { FORM_MSG } from "@/lib/form-messages"
import { lastInputModality } from "@/lib/input-modality"
import { Popover, PopoverContent, PopoverTrigger } from "./popover"
import { selectTriggerClass } from "./select"

export type ComboOption = {
  value: string
  label: string
  keywords?: string[]
  group?: string
  disabled?: boolean
  /** Kept first and shown whatever the filter ("None", "Anyone"). */
  fixed?: boolean
  /** The id of a note inside the rendered option that describes it. */
  describedBy?: string
}

type Side = "top" | "right" | "bottom" | "left"

// A cmdk item's value is our option value behind a prefix that says whether it is fixed, so the
// module-level filter keeps fixed options by looking at the value alone (no closure over props).
const FIXED = "f:"
// A multi-pick group's own row ("add the whole group") is keyed by its group behind its own prefix.
const GROUP = "g:"
const itemKey = (o: ComboOption) => (o.fixed ? FIXED : "o:") + o.value
const groupKey = (group: string) => GROUP + group
/** Rows that always match: a fixed option and a group's row. While filtering, neither keeps cmdk's highlight. */
const pinned = (key: string) => key.startsWith(FIXED) || key.startsWith(GROUP)

/** Fixed options always match with cmdk's top score, so its re-sort keeps them first. The rest rank by
 *  their label (the first keyword): the exact label, then a prefix, then a substring, then cmdk's fuzzy
 *  match (a weak tail). The other keywords (a description) match only as a whole-word-run substring, so
 *  a short query doesn't light up every description holding its letters in order. */
function filter(value: string, search: string, keywords?: string[]) {
  // A group's row is rendered only while one of its options matches (ComboList decides), so it always matches.
  if (pinned(value)) return 1
  const [label = "", ...rest] = keywords ?? []
  // A handle is typed with its `@`: it never counts as part of the query.
  const q = search.trim().replace(/^@/, "").toLowerCase()
  if (!q) return 0.5
  const name = label.toLowerCase()
  if (name === q) return 0.99
  if (name.startsWith(q)) return 0.9
  if (name.includes(q)) return 0.8
  const fuzzy = defaultFilter(label, q, [])
  if (fuzzy > 0) return fuzzy * 0.5
  return rest.some((k) => k.toLowerCase().includes(q)) ? 0.4 : 0
}

const score = (o: ComboOption, search: string) => filter(itemKey(o), search, [o.label, ...(o.keywords ?? [])])
/** The query as the filter reads it: "" when there is nothing to filter by. */
const query = (search: string) => search.trim().replace(/^@/, "").toLowerCase()

/** A group's name matches a query that starts the name or one of its words: no fuzzy match and no word's middle,
 *  so a short query doesn't open every group. The matched range of the name, if any. */
function groupMatch(group: string, search: string): [number, number] | undefined {
  const q = query(search)
  if (!q) return undefined
  const name = group.toLowerCase()
  // Lower-casing can change a string's length; then the range can't map back to the name, so there is none.
  if (name.length !== group.length) return undefined
  for (let i = name.indexOf(q); i !== -1; i = name.indexOf(q, i + 1))
    if (i === 0 || !/[\p{L}\p{N}]/u.test(name[i - 1] ?? "")) return [i, i + q.length]
  return undefined
}

const NONE: ReadonlySet<string> = new Set()
const toggled = (set: ReadonlySet<string>, key: string, on: boolean) => {
  const next = new Set(set)
  if (on) next.add(key)
  else next.delete(key)
  return next
}

/** Fixed options first, then the current value, then the rest in their order. Grouped options keep
 *  their group (groups in first-seen order, after the ungrouped ones). */
function arrange(options: ComboOption[], value: string) {
  const fixed: ComboOption[] = []
  const current: ComboOption[] = []
  const rest: ComboOption[] = []
  for (const o of options) (o.fixed ? fixed : o.value === value ? current : rest).push(o)
  const loose: ComboOption[] = []
  const groups = new Map<string, ComboOption[]>()
  for (const o of options) if (o.group && !groups.has(o.group)) groups.set(o.group, [])
  for (const o of [...fixed, ...current, ...rest]) {
    if (o.group) groups.get(o.group)?.push(o)
    else loose.push(o)
  }
  return { loose, groups: [...groups] }
}

const inputClass =
  "h-full min-w-0 flex-1 bg-transparent text-sm pointer-coarse:text-base outline-hidden placeholder:text-muted-foreground" // ui-contract:allow the filter field is the popover's only field and opens focused; its caret marks it

const itemClass =
  "relative flex min-h-8 pointer-coarse:min-h-9 cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-sm select-none [overflow-wrap:anywhere] data-[selected=true]:bg-accent data-[disabled=true]:pointer-events-none data-[disabled=true]:text-muted-foreground"

const groupClass =
  "[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground"

/** A checkbox's look inside an option (the option is the control, so this draws only the state). Matches
 *  Checkbox: a disabled checked box (an option already added) is muted. */
function CheckMark({ state, disabled }: { state: boolean | "mixed"; disabled: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-checked={state === true ? "" : undefined}
      data-mixed={state === "mixed" ? "" : undefined}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-card [&>svg]:size-3.5",
        "data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-mixed:border-primary data-mixed:bg-primary data-mixed:text-primary-foreground",
        disabled && "data-checked:border-transparent data-checked:bg-muted-foreground data-checked:text-card",
      )}
    >
      {state === true ? <CheckIcon /> : state === "mixed" ? <MinusIcon /> : null}
    </span>
  )
}

function ComboItem({
  option,
  selected,
  added,
  checkbox,
  onCommit,
  onUncommit,
  renderOption,
}: {
  option: ComboOption
  selected: boolean
  /** Multi-pick: this option was picked in this opening; it stays listed, disabled, marked "Added". */
  added: boolean
  /** Multi-pick with group rows: a checkbox on the left says whether it was added, in place of the check. */
  checkbox: boolean
  onCommit: (value: string) => void
  /** Multi-pick that can untick: an added option stays enabled, and picking it again removes it. */
  onUncommit?: ((value: string) => void) | undefined
  renderOption?: ((option: ComboOption) => React.ReactNode) | undefined
}) {
  if (checkbox)
    return (
      <CommandPrimitive.Item
        value={itemKey(option)}
        keywords={[option.label, ...(option.keywords ?? [])]}
        disabled={option.disabled || (added && !onUncommit)}
        aria-describedby={option.describedBy}
        onSelect={() => (added && onUncommit ? onUncommit(option.value) : onCommit(option.value))}
        // Indented past the group row's chevron, so the boxes line up under the group's box.
        // On touch, under the group's box column (40px past the chevron's).
        className={cn(itemClass, "pr-2 pl-8 pointer-coarse:pl-13")}
      >
        <CheckMark state={added} disabled={added && !onUncommit} />
        <span data-slot="option-label" className="min-w-0 flex-1 truncate">{renderOption ? renderOption(option) : option.label}</span>
        {added ? <span className="sr-only">, Added</span> : null}
      </CommandPrimitive.Item>
    )
  return (
    <CommandPrimitive.Item
      value={itemKey(option)}
      keywords={[option.label, ...(option.keywords ?? [])]}
      disabled={option.disabled || added}
      aria-describedby={option.describedBy}
      onSelect={() => onCommit(option.value)}
      className={itemClass}
    >
      <span className="min-w-0 flex-1 truncate">{renderOption ? renderOption(option) : option.label}</span>
      {added ? <span className="shrink-0 text-xs text-muted-foreground">Added</span> : null}
      <span className="absolute right-2 flex size-4 items-center justify-center">
        {selected || added ? <CheckIcon aria-hidden="true" className="size-4 text-foreground" /> : null}
      </span>
      {/* cmdk's aria-selected marks the highlight, so the current value says so in words. */}
      {selected ? <span className="sr-only">, selected</span> : null}
    </CommandPrimitive.Item>
  )
}

/**
 * A multi-pick group's row: a chevron, the box, the group's name and how much of it is added. Picking the row (a
 * click on the chevron or the name, Enter) opens or closes the group; the box (a click, or Space) ticks the WHOLE
 * group, whatever the filter shows: checked once all of it is added, mixed while only some is.
 */
function GroupRow({
  group,
  heading,
  open,
  total,
  addedCount,
  done,
  locked,
  toAdd,
  toRemove,
  noun,
  onToggle,
  onTick,
}: {
  group: string
  heading: React.ReactNode
  open: boolean
  total: number
  /** How many the box adds now, or (once nothing is left to add) removes: the row's description says so. */
  toAdd: number
  toRemove: number
  addedCount: number
  /** Nothing of the group is left to add. */
  done: boolean
  /** Done and nothing can be removed: the box is muted. */
  locked: boolean
  noun: Noun
  onToggle: () => void
  onTick: () => void
}) {
  const state = done && addedCount > 0 ? true : addedCount > 0 ? "mixed" : false
  const said = addedCount === 0 ? "none added" : addedCount === total ? "all added" : `${addedCount} added`
  const hintId = React.useId()
  const hint = toAdd > 0 ? `Space adds ${plural(toAdd, noun)}` : !locked && toRemove > 0 ? `Space removes ${plural(toRemove, noun)}` : ""
  return (
    <CommandPrimitive.Item
      value={groupKey(group)}
      onSelect={onToggle}
      // ARIA has no aria-expanded on an option: the visible row is a chevron, a box and "3 of 12", and the name says
      // all of it in words. The description says what Space does.
      aria-label={`${group}, ${plural(total, noun)}, ${said}, ${open ? "expanded" : "collapsed"}`}
      aria-describedby={hint ? hintId : undefined}
      data-expanded={open}
      // The whole name on hover, where the row cuts it.
      title={group}
      // Opening, closing or ticking a group keeps the focus (and the caret) in the filter field.
      onMouseDown={(e) => e.preventDefault()}
      // On touch the chevron and the box each take their own 40px column, the row's full height (DESIGN.md → Multi-pick).
      className={cn(itemClass, "pr-2 font-medium pointer-coarse:min-h-10 pointer-coarse:gap-0 pointer-coarse:py-0 pointer-coarse:pl-0")}
    >
      <span
        data-slot="group-toggle"
        className="flex size-4 shrink-0 items-center justify-center self-center text-muted-foreground pointer-coarse:h-auto pointer-coarse:w-10 pointer-coarse:self-stretch"
      >
        {open ? <ChevronDownIcon aria-hidden="true" className="size-4" /> : <ChevronRightIcon aria-hidden="true" className="size-4" />}
      </span>
      {/* The box is its own click target; the row's own pick (open or close) never runs for it. */}
      <span
        data-slot="group-check"
        className="-m-1 flex shrink-0 items-center justify-center p-1 pointer-coarse:m-0 pointer-coarse:w-10 pointer-coarse:self-stretch pointer-coarse:p-0"
        onClick={(e) => {
          e.stopPropagation()
          onTick()
        }}
      >
        <CheckMark state={state} disabled={locked} />
      </span>
      <span className="flex min-w-0 flex-1">{heading}</span>
      <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums pointer-coarse:pl-2">
        {addedCount} of {total}
      </span>
      {hint ? (
        <span id={hintId} className="sr-only">
          {hint}
        </span>
      ) : null}
    </CommandPrimitive.Item>
  )
}

type Noun = { one: string; many: string }
const ITEMS: Noun = { one: "item", many: "items" }
const plural = (n: number, noun: Noun) => `${n} ${n === 1 ? noun.one : noun.many}`

/** Mounted only while open, so the arranging runs per opening, not on every parent render (and every opening starts
 *  with its groups collapsed). */
function ComboList({
  label,
  options,
  value,
  emptyText,
  added,
  groupRows,
  noun = ITEMS,
  onCommit,
  onCommitGroup,
  onUncommit,
  onUncommitGroup,
  onSearch,
  renderOption,
  renderGroup,
  footer,
  onHighlight,
}: {
  /** The combobox's name, given to the listbox. */
  label: string
  options: ComboOption[]
  value: string
  emptyText?: string
  /** Multi-pick mode: the values picked so far. */
  added?: Set<string> | undefined
  /** Multi-pick mode: each group is a row that opens, closes and ticks the whole group (and options show checkboxes). */
  groupRows?: boolean | undefined
  /** What a group's options are, for its row's name ("12 skills"). */
  noun?: Noun | undefined
  onCommit: (value: string) => void
  onCommitGroup?: (values: string[]) => void
  /** Multi-pick that can untick: removes an option added in this opening (the highlight stays). */
  onUncommit?: ((value: string) => void) | undefined
  onUncommitGroup?: ((values: string[]) => void) | undefined
  onSearch: () => void
  renderOption?: ((option: ComboOption) => React.ReactNode) | undefined
  renderGroup?: ((group: string, match?: [number, number]) => React.ReactNode) | undefined
  footer?: React.ReactNode
  /** The option the highlight is on, as the user or cmdk moved it ("" for none or a pick: the caller's note falls back). */
  onHighlight?: ((value: string) => void) | undefined
}) {
  const { loose, groups } = React.useMemo(() => arrange(options, value), [options, value])
  const current = options.find((o) => o.value === value)
  const [search, setSearch] = React.useState("")
  const filtering = query(search) !== ""
  // Group rows: the groups opened by hand (they stay open while the popover is), and the ones closed by hand while
  // filtering (a filter opens every group it matches; a new keystroke opens them again).
  const [openByHand, setOpenByHand] = React.useState(NONE)
  const [closedInFilter, setClosedInFilter] = React.useState(NONE)
  // With group rows, the first highlight is the first row, which with no filter is a (collapsed) group's.
  const [highlight, setHighlight] = React.useState(
    current ? itemKey(current) : groupRows ? (loose[0] ? itemKey(loose[0]) : groups[0] ? groupKey(groups[0][0]) : "") : "",
  )
  // Group rows filter here, not in cmdk: what shows depends on a group being open and on its name matching. A skill
  // match shows its group open with only the matching options (best first); a group-name match shows all of them.
  const tree = React.useMemo(() => {
    if (!groupRows) return undefined
    const ranked = (list: ComboOption[]) =>
      list
        .map((o, i) => ({ o, s: score(o, search), i }))
        .sort((a, b) => b.s - a.s || a.i - b.i)
    const looseShown = filtering ? ranked(loose).filter((x) => x.s > 0).map((x) => x.o) : loose
    const shown = groups.flatMap(([group, members]) => {
      if (!filtering) {
        const open = openByHand.has(group)
        return [{ group, members, open, shown: open ? members : [], match: undefined }]
      }
      const match = groupMatch(group, search)
      const byName = !!match
      const hits = ranked(members).filter((x) => x.s > 0 || byName)
      if (hits.length === 0) return []
      const open = !closedInFilter.has(group)
      return [{ group, members, open, shown: open ? hits.map((x) => x.o) : [], match }]
    })
    return { loose: looseShown, groups: shown, options: [...looseShown, ...shown.flatMap((g) => g.shown)] }
  }, [groupRows, loose, groups, search, filtering, openByHand, closedInFilter])
  // Fixed options stay on top while filtering (score 1), so cmdk's "highlight the first row" would pick
  // "None" and Enter would commit it. While the highlight is cmdk's own (no arrow or pointer move since the
  // last keystroke), a fixed row (or a group's row) is swapped for the best real match.
  const moved = React.useRef(false)
  // Group rows: the highlight reached a group's row by an arrow key, so Space and Left/Right act on the row even
  // while filtering (otherwise they type a space and move the caret).
  const arrowed = React.useRef(false)
  // Two steps (the fixed key lands in state first, then the swap) so cmdk, which only follows a changed
  // `value` prop, is told again each time it re-highlights the fixed row.
  React.useEffect(() => {
    if (moved.current || !filtering || !pinned(highlight)) return
    let best: { key: string; score: number } | undefined
    for (const o of tree ? tree.options : options) {
      if (o.fixed || o.disabled) continue
      const s = score(o, search)
      // A group-name match lists options that don't match themselves (score 0): they still beat the group's row.
      if ((s > 0 || tree) && (!best || s > best.score)) best = { key: itemKey(o), score: s }
    }
    if (best) setHighlight(best.key)
  }, [highlight, search, filtering, options, tree])
  // Group rows: the highlight follows the keyboard or the filter (not the pointer), so it is scrolled to. cmdk scrolls
  // on its own arrow moves only, never for the filter's best match (a controlled `value`), and never brings a group's
  // row into view, so a highlight on a group's first option would leave its row scrolled out. Here the row comes into
  // view, then the option (just below it). A pointer's highlight never scrolls the list under it.
  const follow = React.useRef(false)
  const listRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!tree || !follow.current) return
    const items = listRef.current?.querySelectorAll<HTMLElement>("[cmdk-item]") ?? []
    const el = [...items].find((i) => i.getAttribute("data-value") === highlight)
    const above = el?.previousElementSibling
    if (above instanceof HTMLElement && above.hasAttribute("data-expanded")) above.scrollIntoView?.({ block: "nearest" })
    el?.scrollIntoView?.({ block: "nearest" })
  }, [highlight, tree])
  // A pick in multi mode keeps the popover open, so the highlight (on the row just disabled) moves on
  // to the next enabled row that still matches the filter.
  // Unmounting (the popover closed) leaves no highlight.
  const told = React.useRef(onHighlight)
  told.current = onHighlight
  React.useEffect(() => () => told.current?.(""), [])
  const commit = (picked: string) => {
    if (added) {
      onHighlight?.("")
      const flat = tree ? tree.options : [...loose, ...groups.flatMap(([, members]) => members)]
      const from = flat.findIndex((o) => o.value === picked)
      const next = flat
        .slice(from + 1)
        .find(
          (o) =>
            !o.disabled &&
            !added.has(o.value) &&
            (!search || !!tree || o.fixed || score(o, search) > 0),
        )
      if (next) setHighlight(itemKey(next))
    }
    onCommit(picked)
  }
  const item = (o: ComboOption) => (
    <ComboItem
      key={itemKey(o)}
      option={o}
      selected={o.value === value}
      added={added?.has(o.value) ?? false}
      checkbox={!!groupRows}
      onCommit={commit}
      onUncommit={onUncommit}
      renderOption={renderOption}
    />
  )
  const toggle = (group: string, open: boolean) => {
    if (filtering) setClosedInFilter((s) => toggled(s, group, !open))
    else setOpenByHand((s) => toggled(s, group, open))
  }
  // A tick acts on the whole group, filter or not: it adds all that is left, or once nothing is, removes what was
  // added. The highlight stays on the group's row.
  const tick = (members: ComboOption[], group: string) => {
    const toAdd = members.filter((o) => !o.disabled && !added?.has(o.value)).map((o) => o.value)
    const toRemove = members.filter((o) => added?.has(o.value)).map((o) => o.value)
    if (toAdd.length === 0 && (!onUncommitGroup || toRemove.length === 0)) return
    setHighlight(groupKey(group))
    onHighlight?.("")
    if (toAdd.length > 0) onCommitGroup?.(toAdd)
    else onUncommitGroup?.(toRemove)
  }
  const onGroupKey = (e: React.KeyboardEvent) => {
    if (!tree || !highlight.startsWith(GROUP) || e.nativeEvent.isComposing) return
    if (filtering && !arrowed.current) return
    const g = tree.groups.find((x) => groupKey(x.group) === highlight)
    if (!g) return
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault()
      toggle(g.group, e.key === "ArrowRight")
    } else if (e.key === " ") {
      e.preventDefault()
      tick(g.members, g.group)
    }
  }
  return (
    <CommandPrimitive
      label="Search"
      filter={filter}
      shouldFilter={!groupRows}
      value={highlight}
      onValueChange={(key) => {
        setHighlight(key)
        onHighlight?.(pinned(key) ? "" : key.slice(2))
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
          moved.current = true
          arrowed.current = true
        }
        follow.current = true
        onGroupKey(e)
      }}
      className="flex min-h-0 flex-col"
    >
      <div className="flex h-9 items-center gap-2 border-b border-border px-2.5">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <CommandPrimitive.Input
          placeholder="Search…"
          onValueChange={(s) => {
            moved.current = false
            arrowed.current = false
            follow.current = true
            setSearch(s)
            setClosedInFilter(NONE)
            onSearch()
          }}
          className={inputClass}
        />
      </div>
      {/* A fixed height: the popover doesn't resize as the filter narrows, and nothing animates it. */}
      <CommandPrimitive.List
        ref={listRef}
        label={label}
        onPointerMove={() => {
          moved.current = true
          arrowed.current = false
          follow.current = false
        }}
        className="h-72 min-h-0 overflow-y-auto overscroll-contain scroll-py-1 p-1"
      >
        <CommandPrimitive.Empty className="py-6 text-center text-sm text-muted-foreground">
          {emptyText}
        </CommandPrimitive.Empty>
        {/* Ungrouped options sit in a heading-less group: cmdk's re-sort appends loose items after
            every group, which would push fixed options below a group while filtering. */}
        <CommandPrimitive.Group>{(tree ? tree.loose : loose).map(item)}</CommandPrimitive.Group>
        {tree
          ? tree.groups.map(({ group, members, open, shown, match }) => {
              const addable = members.filter((o) => !o.disabled)
              const addedCount = members.filter((o) => added?.has(o.value)).length
              const done = addable.every((o) => added?.has(o.value))
              return (
                // The heading still names the group for assistive tech; the group's row shows it.
                <CommandPrimitive.Group
                  key={group}
                  heading={group}
                  className="not-first:mt-1 not-first:border-t not-first:border-border not-first:pt-1 [&_[cmdk-group-heading]]:sr-only"
                >
                  <GroupRow
                    group={group}
                    heading={renderGroup ? renderGroup(group, match) : group}
                    open={open}
                    total={members.length}
                    toAdd={addable.filter((o) => !added?.has(o.value)).length}
                    toRemove={addedCount}
                    addedCount={addedCount}
                    done={done}
                    locked={done && (!onUncommitGroup || addedCount === 0)}
                    noun={noun}
                    onToggle={() => toggle(group, !open)}
                    onTick={() => tick(members, group)}
                  />
                  {shown.map(item)}
                </CommandPrimitive.Group>
              )
            })
          : groups.map(([group, members]) => (
              <CommandPrimitive.Group
                key={group}
                heading={renderGroup ? renderGroup(group) : group}
                className={groupClass}
              >
                {members.map(item)}
              </CommandPrimitive.Group>
            ))}
      </CommandPrimitive.List>
      {footer}
    </CommandPrimitive>
  )
}

/** A searchable pick that looks exactly like a Select. Arrow keys move the highlight; only Enter
 *  or a click commits (DESIGN.md → Combobox). */
function Combobox({
  value,
  onValueChange,
  options,
  placeholder,
  emptyText,
  noMatchesText = FORM_MSG.noMatches,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
  id,
  disabled,
  pending,
  renderOption,
  renderValue,
  triggerClassName,
  onOpen,
  onClose,
  onBlur,
  multiple,
  trigger,
  renderGroup,
  footer,
  onHighlight,
}: {
  value: string
  onValueChange: (value: string) => void
  options: ComboOption[]
  placeholder?: string
  emptyText?: string
  /** Multi-pick: what a filter that matches nothing says. */
  noMatchesText?: string | undefined
  "aria-label": string
  "aria-invalid"?: boolean | undefined
  "aria-describedby"?: string | undefined
  id?: string | undefined
  disabled?: boolean | undefined
  /** A commit is saving: the trigger reads as disabled and won't open, but stays focusable, so the
   *  focus the closing popover hands back isn't dropped on <body> (a disabled button can't take it). */
  pending?: boolean | undefined
  /** One row renderer for every option (a stable function, not a closure per option); defaults to the label. */
  renderOption?: (option: ComboOption) => React.ReactNode
  renderValue?: (value: string) => React.ReactNode
  triggerClassName?: string
  /** Called each time the popover opens (for work that should wait for the first look). */
  onOpen?: () => void
  /** Called each time the popover closes (after a pick in single mode, or Escape, outside click). */
  onClose?: () => void
  onBlur?: (e: React.FocusEvent<HTMLButtonElement>) => void
  /** Multi-pick: a pick calls `onValueChange` and `announce("Added <label>")` and keeps the popover open;
   *  picked options stay listed, disabled and marked "Added" until it closes, and are left out the next
   *  time it opens. The list is still a single-select listbox (never aria-multiselectable). */
  multiple?: {
    added: Set<string>
    announce: (label: string) => void
    /** Each group is a row, collapsed on opening, that opens to list its options (each with a checkbox) and whose box
     *  adds or removes the whole group in one pick, whatever the filter. A filter also matches group names. */
    groupRows?: boolean | undefined
    /** With group rows: what the options are, for counts ("12 skills", "Added 12 skills"). */
    noun?: Noun | undefined
    /** With group rows: a group's tick adds its values in one call (or, without it, one `onValueChange` per value). */
    addMany?: ((values: string[]) => void) | undefined
    /** With group rows: picking an added option (or a fully added group's row) again removes it. */
    remove?: ((value: string) => void) | undefined
  }
  /** A caller-supplied trigger (one element) in place of the default Select-shaped button. */
  trigger?: React.ReactElement
  /** A heading per group, in place of its name (a stable function): a long path that truncates in the middle. With
   *  group rows, a filter that matches the name passes the matched range, to keep it in view. */
  renderGroup?: (group: string, match?: [number, number]) => React.ReactNode
  /** A muted line under the list (what was left out and why). */
  footer?: React.ReactNode
  /** The option under the highlight while open (hover or arrow keys), "" when none or just after a pick. */
  onHighlight?: (value: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  // Multi-pick: what was already added when the popover opened, left out of its options.
  const [leftOut, setLeftOut] = React.useState<Set<string>>()
  // Once the filter is used, the popover's placement is frozen so it never flips while open: the side
  // it landed on, plus how far collision shift had moved it along the trigger (as an alignment offset,
  // since locking turns collision handling, flip and shift alike, off).
  const [lock, setLock] = React.useState<{ side: Side; offset: number; at: number }>()
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)

  const selected = options.find((o) => o.value === value)
  const empty = !selected && value === ""
  const shown = empty ? placeholder : renderValue ? renderValue(value) : (selected?.label ?? value)

  const onOpenChange = (next: boolean) => {
    if (next && pending) return
    setOpen(next)
    // Reset on open, not on close, so a locked popover doesn't jump while it fades out.
    if (next) {
      setLock(undefined)
      if (multiple) setLeftOut(new Set(multiple.added))
      onOpen?.()
    } else {
      onClose?.()
    }
  }
  const lockPlacement = () => {
    const content = contentRef.current
    const side = content?.getAttribute("data-side") as Side | null | undefined
    if (lock || !content || !side) return
    const c = content.getBoundingClientRect()
    const t = triggerRef.current?.getBoundingClientRect()
    const along = side === "top" || side === "bottom" ? "left" : "top"
    setLock({ side, offset: t ? c[along] - t[along] : 0, at: t ? t[along] : 0 })
  }
  // The offset is relative to the trigger: if the trigger moves while locked (the empty "Allow profiles…" ghost
  // becomes the "Add profile" row after a pick), the frozen offset would carry the content off the viewport, so
  // collision handling comes back on.
  React.useLayoutEffect(() => {
    const t = triggerRef.current?.getBoundingClientRect()
    if (!lock || !t) return
    const along = lock.side === "top" || lock.side === "bottom" ? "left" : "top"
    if (Math.abs(t[along] - lock.at) > 1) setLock(undefined)
  })
  // A key that closes an overlay closes it at once (DESIGN.md → Motion).
  const stampInstant = () => contentRef.current?.setAttribute("data-instant", "")
  // Primitives, not the inline `multiple` object, so the list is only filtered again when the options or
  // the opening's snapshot change.
  const isMulti = !!multiple
  const listed = React.useMemo(
    () => (isMulti && leftOut ? options.filter((o) => !leftOut.has(o.value)) : options),
    [options, isMulti, leftOut],
  )
  const commit = (next: string) => {
    if (multiple) {
      lockPlacement()
      multiple.announce(`Added ${options.find((o) => o.value === next)?.label ?? next}`)
      onValueChange(next)
      return
    }
    if (lastInputModality() === "keyboard") stampInstant()
    onOpenChange(false)
    onValueChange(next)
  }

  const remove = multiple?.remove
  const label = (v: string) => options.find((o) => o.value === v)?.label ?? v
  // A group's tick is announced by its size, never as a list of names.
  const many = (values: string[]) => (values.length === 1 ? label(values[0] ?? "") : plural(values.length, multiple?.noun ?? ITEMS))
  const commitGroup = (values: string[]) => {
    if (!multiple || values.length === 0) return
    lockPlacement()
    multiple.announce(`Added ${many(values)}`)
    if (multiple.addMany) multiple.addMany(values)
    else for (const v of values) onValueChange(v)
  }

  const uncommit = remove
    ? (v: string) => {
        lockPlacement()
        multiple.announce(`Removed ${label(v)}`)
        remove(v)
      }
    : undefined
  const uncommitGroup = remove
    ? (values: string[]) => {
        lockPlacement()
        multiple.announce(`Removed ${many(values)}`)
        for (const v of values) remove(v)
      }
    : undefined

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild ref={triggerRef}>
        {trigger ?? (
        <button
          type="button"
          role="combobox"
          id={id}
          disabled={disabled}
          aria-disabled={pending || undefined}
          aria-busy={pending || undefined}
          onBlur={onBlur}
          aria-label={ariaLabel}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          data-slot="combobox-trigger"
          data-placeholder={empty ? "" : undefined}
          className={cn(selectTriggerClass, triggerClassName)}
          // Like a Select, an arrow key opens it (the input-modality listener stamps it instant).
          onKeyDown={(e) => {
            if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault()
              onOpenChange(true)
            }
          }}
        >
          {/* A flex item that shrinks below its content and clips it: text gets its own ellipsis and a
              rendered value (an agent chip) shrinks with the slot, so its parts truncate. `relative`
              keeps the content's sr-only (absolute) spans inside the clip, off the page's width. */}
          <span data-slot="combobox-value" className="relative flex min-w-0 flex-1 overflow-hidden">
            {typeof shown === "string" ? <span className="truncate">{shown}</span> : shown}
          </span>
          <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
        </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        align="start"
        side={lock?.side}
        alignOffset={lock?.offset ?? 0}
        avoidCollisions={!lock}
        // Sideways it keeps to the page's 16px gutters (its width tops out at the viewport less 2rem), so on a
        // small screen it never pokes past a card that reaches them.
        collisionPadding={{ top: 8, bottom: 8, left: 16, right: 16 }}
        onEscapeKeyDown={stampInstant}
        aria-label={ariaLabel}
        className="max-h-(--radix-popover-content-available-height) w-[max(var(--radix-popover-trigger-width),min(24rem,calc(100vw-2rem)))] max-w-[calc(100vw-2rem)] gap-0 p-0"
      >
        <ComboList
          label={ariaLabel}
          options={listed}
          value={value}
          // Multi: once something is listed, an empty result is the filter's, not an empty list.
          emptyText={isMulti && listed.length > 0 ? noMatchesText : emptyText}
          added={multiple?.added}
          groupRows={multiple?.groupRows}
          noun={multiple?.noun}
          onCommit={commit}
          onCommitGroup={commitGroup}
          onUncommit={uncommit}
          onUncommitGroup={uncommitGroup}
          onSearch={lockPlacement}
          renderOption={renderOption}
          renderGroup={renderGroup}
          footer={footer}
          onHighlight={onHighlight}
        />
      </PopoverContent>
    </Popover>
  )
}

export { Combobox }
