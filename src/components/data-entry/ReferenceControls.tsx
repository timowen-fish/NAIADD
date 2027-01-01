import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEventHandler } from "react";
import { createPortal } from "react-dom";
import { joinFlatChoices, splitFlatChoices, unionChoices } from "../../services/specimenDetailsModel";
import { customSingleChoice, filterSingleChoices, type SingleChoice } from "../../services/singleReferenceChoiceModel";
import "../../styles/ReferenceControls.css";

export type SpeciesChoice = { ScientificName: string; CommonName?: string|null; BOVA?: string|number|null };

export function SpeciesReferencePicker({value,species,onSelect,inputRef,onKeyDown,label="Scientific name",inputId}:{
  value:string; species:readonly SpeciesChoice[]; onSelect:(species:SpeciesChoice|null)=>void;
  inputRef?:(element:HTMLInputElement|null)=>void; onKeyDown?:KeyboardEventHandler<HTMLInputElement>;
  label?:string; inputId?:string;
}) {
  const id=useId();
  const [query,setQuery]=useState<string|null>(null);
  const [open,setOpen]=useState(false);
  const [browseAll,setBrowseAll]=useState(false);
  const [highlight,setHighlight]=useState(-1);
  const anchor=useRef<HTMLInputElement|null>(null);
  const [position,setPosition]=useState<{left:number;top:number;width:number;maxHeight:number}|null>(null);
  const [notice,setNotice]=useState("");
  const shown=query??value;
  const normalized=shown.trim().toLowerCase();
  const filter=browseAll?"":normalized;
  const matches=useMemo(()=>{
    if(!open)return [];
    const unique=new Map<string,SpeciesChoice>();
    for(const s of species){
      const scientific=s.ScientificName.trim();
      if(!scientific)continue;
      const hay=scientific.toLowerCase(),common=String(s.CommonName??"").toLowerCase();
      if(!filter || hay.includes(filter)||common.includes(filter)||String(s.BOVA??"").includes(filter))
        if(!unique.has(hay+"|"+String(s.BOVA??"")))unique.set(hay+"|"+String(s.BOVA??""),s);
    }
    return [...unique.values()].sort((a,b)=>Number(!a.ScientificName.toLowerCase().startsWith(filter))-Number(!b.ScientificName.toLowerCase().startsWith(filter)) || a.ScientificName.localeCompare(b.ScientificName));
  },[open,filter,species]);
  useLayoutEffect(()=>{
    if(!open || !anchor.current)return;
    function place(){
      const rect=anchor.current?.getBoundingClientRect();
      if(!rect)return;
      const clip=anchor.current?.closest(".musselTableShell")?.getBoundingClientRect();
      if(clip&&(rect.bottom<=clip.top||rect.top>=clip.bottom||rect.right<=clip.left||rect.left>=clip.right)){setOpen(false);return;}
      const width=Math.max(0,Math.min(Math.max(rect.width,260),window.innerWidth-16));
      const below=window.innerHeight-rect.bottom-8,above=rect.top-8;
      const height=Math.max(90,Math.min(250,Math.max(below,above)));
      setPosition({left:Math.max(8,Math.min(rect.left,window.innerWidth-width-8)),top:below>=height||below>=above?rect.bottom:Math.max(8,rect.top-height),width,maxHeight:height});
    }
    place();
    window.addEventListener("resize",place);
    window.addEventListener("scroll",place,true);
    return()=>{window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);};
  },[open]);
  useEffect(()=>{
    if(open&&highlight>=0)document.getElementById(id+"-"+highlight)?.scrollIntoView({block:"nearest"});
  },[open,highlight,id]);
  const exact=()=>{
    const found=species.filter(s=>s.ScientificName.trim().toLowerCase()===normalized);
    return found.length===1?found[0]:undefined;
  };
  function choose(s:SpeciesChoice|null){
    onSelect(s);setQuery(null);setOpen(false);setHighlight(-1);setNotice("");
  }
  function finish(){
    if(query!==null){
      if(!normalized)choose(null);
      else if(exact())choose(exact()!);
      else if(shown!==value)setNotice("Choose a species from the reference list. The previous value was retained.");
    }
    setQuery(null);setOpen(false);
  }
  return <div className="entry-species-picker">
    <input id={inputId} ref={element=>{anchor.current=element;inputRef?.(element);}} role="combobox" aria-label={label} aria-autocomplete="list"
      aria-expanded={open} aria-controls={id+"-list"} aria-activedescendant={open&&matches[highlight]?id+"-"+highlight:undefined}
      autoComplete="off" placeholder="Search scientific or common name" value={shown}
      onFocus={e=>{setOpen(true);setBrowseAll(true);setHighlight(-1);setNotice("");e.currentTarget.select();}}
      onChange={e=>{setBrowseAll(false);setQuery(e.target.value);setOpen(true);setHighlight(0);setNotice("");}}
      onBlur={finish}
      onKeyDown={e=>{
        if(e.key==="Escape"){setQuery(null);setOpen(false);setNotice("");e.stopPropagation();return;}
        if(!open && (e.key==="ArrowDown" || e.key==="ArrowUp")){e.preventDefault();setOpen(true);setBrowseAll(true);setHighlight(0);return;}
        if(open&&matches.length&&(e.key==="ArrowDown"||e.key==="ArrowUp")){
          e.preventDefault();setHighlight(i=>Math.max(0,Math.min(matches.length-1,i+(e.key==="ArrowDown"?1:-1))));return;
        }
        if(open&&e.key==="Enter"&&matches.length&&(highlight>=0||!!query?.trim())){
          e.preventDefault();choose(matches[highlight]??exact()??matches[0]);return;
        }
        if(e.key==="Enter"&&query!==null&&normalized&&!exact()){e.preventDefault();setNotice("Select a species from the reference table.");return;}
        if(e.key==="Tab"&&query!==null)finish();
        onKeyDown?.(e);
      }}/>
    <button type="button" className="entry-species-toggle" tabIndex={-1} aria-label={"Browse "+label+" options"} aria-expanded={open} onMouseDown={e=>e.preventDefault()} onClick={()=>{if(open){finish();}else{anchor.current?.focus();setBrowseAll(true);setOpen(true);setHighlight(-1);}}}>▾</button>
    {open&&position&&createPortal(<div className="entry-species-options" style={position} id={id+"-list"} role="listbox" aria-label={label+" options"}>
      {matches.map((s,i)=><button key={s.ScientificName+"|"+String(s.BOVA??"")} id={id+"-"+i} role="option" aria-selected={i===highlight} tabIndex={-1}
        type="button" className={i===highlight?"selected":""} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(s)}>
        <em>{s.ScientificName}</em>{s.CommonName&&<small>{s.CommonName}</small>}{s.BOVA!=null&&String(s.BOVA)&&<small>BOVA {s.BOVA}</small>}
      </button>)}
      {!matches.length&&<p>{species.length?"No matching reference species.":"Species reference table unavailable."}</p>}
    </div>,document.body)}
    {notice&&<small className="entry-reference-notice" role="status">{notice}</small>}
  </div>;
}

export function MultiReferenceSelect({label,value,options,onChange,allowCustom=false,inputId,required=false,compact=false,triggerRef,onKeyDown,disabled=false}:{
  label:string;value:string;options:readonly string[];onChange:(value:string)=>void;allowCustom?:boolean;
  inputId?:string;required?:boolean;compact?:boolean;triggerRef?:(element:HTMLButtonElement|null)=>void;
  onKeyDown?:KeyboardEventHandler<HTMLButtonElement>;disabled?:boolean;
}){
  const id=useId();
  const [open,setOpen]=useState(false);
  const [search,setSearch]=useState("");
  const [custom,setCustom]=useState("");
  const anchor=useRef<HTMLButtonElement|null>(null);
  const panel=useRef<HTMLDivElement|null>(null);
  const searchBox=useRef<HTMLInputElement|null>(null);
  const [position,setPosition]=useState<{left:number;top?:number;bottom?:number;width:number;maxHeight:number}|null>(null);
  const selected=useMemo(()=>splitFlatChoices(value,options),[value,options]);
  const filtered=useMemo(()=>{
    if(!open)return [];
    const choices=[...selected,...unionChoices(options).filter(option=>!selected.some(v=>v.toLowerCase()===option.toLowerCase()))];
    return choices.filter(v=>v.toLowerCase().includes(search.trim().toLowerCase()));
  },[open,selected,options,search]);
  function close(restoreFocus=false){
    setOpen(false);setSearch("");setCustom("");
    if(restoreFocus)anchor.current?.focus();
  }
  useLayoutEffect(()=>{
    if(!open)return;
    function place(){
      const rect=anchor.current?.getBoundingClientRect();
      if(!rect)return;
      const clip=anchor.current?.closest(".musselTableShell")?.getBoundingClientRect();
      if(rect.bottom<0||rect.top>window.innerHeight||rect.right<0||rect.left>window.innerWidth||
        (clip&&(rect.bottom<=clip.top||rect.top>=clip.bottom||rect.right<=clip.left||rect.left>=clip.right))){setOpen(false);return;}
      const width=Math.min(Math.max(rect.width,320),window.innerWidth-16);
      const below=window.innerHeight-rect.bottom-12,above=rect.top-12;
      const up=below<310&&above>below;
      setPosition({left:Math.max(8,Math.min(rect.left,window.innerWidth-width-8)),
        ...(up?{bottom:window.innerHeight-rect.top+4}:{top:rect.bottom+4}),
        width,maxHeight:Math.max(80,Math.min(360,up?above:below))});
    }
    place();window.addEventListener("resize",place);window.addEventListener("scroll",place,true);
    return()=>{window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);};
  },[open]);
  useEffect(()=>{
    if(!open||!position)return;
    searchBox.current?.focus({preventScroll:true});
    // Focus only when opening, not when a scroll event repositions the panel.
  },[open,!!position]);
  useEffect(()=>{
    if(!open)return;
    function outside(e:PointerEvent){
      const target=e.target as Node|null;
      if(target&&!anchor.current?.contains(target)&&!panel.current?.contains(target)){setOpen(false);setSearch("");setCustom("");}
    }
    document.addEventListener("pointerdown",outside);
    return()=>document.removeEventListener("pointerdown",outside);
  },[open]);
  function toggle(option:string){onChange(joinFlatChoices(selected.includes(option)?selected.filter(v=>v!==option):[...selected,option]));}
  function addOther(){
    const item=custom.trim();if(!item)return;
    const existing=options.find(v=>v.toLowerCase()===item.toLowerCase())??selected.find(v=>v.toLowerCase()===item.toLowerCase())??item;
    onChange(joinFlatChoices([...selected,existing]));setCustom("");setSearch("");
  }
  return <div className={"entry-multi-picker"+(compact?" compact":"")}>
    <button id={inputId} type="button" ref={el=>{anchor.current=el;triggerRef?.(el);}} className="entry-multi-trigger"
      aria-label={label+(required?" (required)":"")+(selected.length?": "+selected.join(", "):"")}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id+"-panel"} title={selected.join(" · ")||label}
      disabled={disabled} onKeyDown={e=>{if(e.key==="Tab")onKeyDown?.(e);}}
      onClick={()=>{if(open)close();else{setPosition(null);setSearch("");setCustom("");setOpen(true);}}}>
      <span className={selected.length?"entry-multi-value":"entry-multi-placeholder"}>{selected.length?selected.join(" · "):"Select…"}</span>
      <span className="entry-multi-caret" aria-hidden="true">▾</span>
    </button>
    {open&&position&&createPortal(<div ref={panel} id={id+"-panel"} className="entry-multi-panel" style={position}
      role="dialog" aria-label={label} onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close(true);}}}
      onBlur={e=>{if(e.relatedTarget&&!panel.current?.contains(e.relatedTarget as Node)&&!anchor.current?.contains(e.relatedTarget as Node))close();}}>
      <div className="entry-multi-heading"><strong>{label}</strong><span>{selected.length} selected</span></div>
      <input ref={searchBox} type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search options…" aria-label={"Search "+label}/>
      <div className="entry-multi-options">
        {filtered.map(option=><label key={option}><input type="checkbox" checked={selected.includes(option)} onChange={()=>toggle(option)}/><span>{option}</span></label>)}
        {!filtered.length&&<small>No matching options</small>}
      </div>
      {allowCustom&&<div className="entry-multi-custom"><input value={custom} onChange={e=>setCustom(e.target.value)} placeholder="Add another value" aria-label={"Other "+label}
        onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();addOther();}}}/>
        <button type="button" disabled={!custom.trim()} onClick={addOther}>Add</button></div>}
      <div className="entry-multi-footer"><button type="button" disabled={!selected.length} onClick={()=>onChange("")}>Clear selections</button>
        <button type="button" className="entry-multi-done" onClick={()=>close(true)}>Done</button></div>
    </div>,document.body)}
  </div>;
}

/** Single-choice counterpart to the shared reference controls. Values stay
 * distinct from display labels, so choosing a label cannot alter a data key. */
export function SingleReferenceSelect<T extends string>({
  label, value, options, onChange, disabled = false, inputId, required = false,
  searchable = false, onCustomValue,
}: {
  label: string;
  value: T;
  options: readonly SingleChoice<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  inputId?: string;
  required?: boolean;
  searchable?: boolean;
  onCustomValue?: (value: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(null);
  const selected = options.findIndex(option => option.value === value);
  const expanded = open && !disabled;
  const withSearch = searchable || !!onCustomValue;
  const visible = useMemo(() => withSearch ? filterSingleChoices(options, query) : options, [options, query, withSearch]);
  const custom = onCustomValue ? customSingleChoice(options, query) : "";
  const choiceCount = visible.length + Number(!!custom);

  function close(restoreFocus = false) {
    setOpen(false);
    setPosition(null);
    setQuery("");
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function show(index = Math.max(0, selected)) {
    if (disabled || (!options.length && !onCustomValue)) return;
    setQuery("");
    setActive(index);
    setOpen(true);
  }

  function choose(index: number) {
    if (disabled) return;
    const option = visible[index];
    if (option) {
      close(true);
      if (option.value !== value) onChange(option.value);
    } else if (index === visible.length && custom && onCustomValue) {
      close(true);
      onCustomValue(custom);
    }
  }

  function move(delta: number) {
    setActive(index => choiceCount ? Math.max(0, Math.min(choiceCount - 1, index + delta)) : -1);
  }

  useLayoutEffect(() => {
    if (!expanded) return;
    function place() {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) {
        setOpen(false);
        setPosition(null);
        return;
      }
      const width = Math.min(Math.max(rect.width, 180), window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const desiredHeight = Math.min(300, options.length * 38 + (withSearch ? 90 : 12));
      const up = below < desiredHeight && above > below;
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        ...(up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
        width,
        maxHeight: Math.max(48, Math.min(desiredHeight, up ? above : below)),
      });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [expanded, options.length, withSearch]);

  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) {
      const target = event.target as Node | null;
      if (target && !trigger.current?.contains(target) && !panel.current?.contains(target)) {
        setOpen(false);
        setPosition(null);
        setQuery("");
      }
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [expanded]);

  const positioned = !!position;
  useEffect(() => {
    if (expanded && positioned && withSearch) searchBox.current?.focus({ preventScroll: true });
  }, [expanded, positioned, withSearch]);

  useEffect(() => {
    if (expanded && positioned && active >= 0) document.getElementById(id + "-" + active)?.scrollIntoView({ block: "nearest" });
  }, [expanded, active, id, positioned]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
      setPosition(null);
      setQuery("");
    }
  }, [disabled, open]);

  const entries = expanded ? <>{visible.map((option, index) => (
    <button key={"value-" + option.value} id={id + "-" + index} role="option" type="button" tabIndex={-1}
      aria-selected={option.value === value}
      className={index === active ? "active" : ""}
      onMouseDown={event => event.preventDefault()}
      onMouseEnter={() => setActive(index)}
      onClick={() => choose(index)}>
      <span>{option.label}</span>
      {option.value === value && <span className="entry-single-check" aria-hidden="true">✓</span>}
    </button>
  ))}
  {custom && <button id={id + "-" + visible.length} role="option" type="button" tabIndex={-1}
    aria-selected={false} className={active === visible.length ? "active" : ""}
    onMouseDown={event => event.preventDefault()} onMouseEnter={() => setActive(visible.length)}
    onClick={() => choose(visible.length)}>Use custom value: {custom}</button>}
  {!choiceCount && <p className="entry-reference-notice">No matching choices.</p>}</> : null;

  return (
    <div className="entry-multi-picker entry-single-picker">
      <button
        id={inputId} ref={trigger} type="button" role="combobox"
        className="entry-multi-trigger"
        aria-label={label + ": " + (options[selected]?.label ?? "Select")}
        aria-required={required}
        aria-haspopup="listbox" aria-expanded={expanded}
        aria-controls={expanded ? id + "-options" : undefined}
        aria-activedescendant={expanded && positioned && !withSearch && active >= 0 && active < choiceCount ? id + "-" + active : undefined}
        disabled={disabled}
        onClick={() => expanded ? close() : show()}
        onBlur={event => { if (!panel.current?.contains(event.relatedTarget)) close(); }}
        onKeyDown={event => {
          if (event.key === "Escape" && expanded) {
            event.preventDefault(); event.stopPropagation(); close(); return;
          }
          if (event.key === "Tab") { close(); return; }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!expanded) show();
            else move(event.key === "ArrowDown" ? 1 : -1);
            return;
          }
          if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            const index = event.key === "Home" ? 0 : options.length - 1;
            if (expanded) setActive(index); else show(index);
            return;
          }
          if (expanded && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault(); choose(active); return;
          }
          if (expanded && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const next = visible.findIndex(option => option.label.toLowerCase().startsWith(event.key.toLowerCase()));
            if (next >= 0) { event.preventDefault(); setActive(next); }
          }
        }}
      >
        <span className="entry-multi-value">{options[selected]?.label ?? "Select…"}</span>
        <span className="entry-multi-caret" aria-hidden="true">▾</span>
      </button>
      {expanded && position && createPortal(
        <div ref={panel} id={withSearch ? undefined : id + "-options"} className="entry-multi-panel entry-single-panel"
          role={withSearch ? undefined : "listbox"} aria-label={label} style={position}
          onBlur={event => { if (!panel.current?.contains(event.relatedTarget) && !trigger.current?.contains(event.relatedTarget)) close(); }}>
          {withSearch ? <>
            <input ref={searchBox} className="entry-single-search" role="combobox" aria-label={"Search " + label}
              aria-expanded={expanded} aria-autocomplete="list" aria-controls={id + "-options"}
              aria-activedescendant={active >= 0 && active < choiceCount ? id + "-" + active : undefined}
              value={query} autoComplete="off" placeholder={onCustomValue ? "Search or enter a custom value" : "Search choices"}
              onChange={event => { setQuery(event.target.value); setActive(0); }}
              onKeyDown={event => {
                if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
                else if (event.key === "Tab") { close(true); }
                else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); move(event.key === "ArrowDown" ? 1 : -1); }
                else if (event.key === "Enter" && choiceCount) { event.preventDefault(); choose(active < 0 ? 0 : active); }
              }}/>
            <div className="entry-single-options" id={id + "-options"} role="listbox" aria-label={label}>{entries}</div>
          </> : entries}
        </div>, document.body)}
    </div>
  );
}
