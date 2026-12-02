import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 14, className = "", children, ...rest }: IconProps): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function BrandMark({ size = 18, className = "" }: IconProps): React.ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <rect
        x="1.5"
        y="1.5"
        width="17"
        height="17"
        rx="4.5"
        stroke="currentColor"
        strokeOpacity="0.45"
        strokeWidth="1.25"
        fill="currentColor"
        fillOpacity="0.1"
      />
      <circle cx="6.2" cy="13.2" r="1.7" fill="currentColor" />
      <circle cx="10.2" cy="6.6" r="1.7" fill="currentColor" />
      <circle cx="14.1" cy="12.6" r="1.7" fill="currentColor" fillOpacity="0.85" />
      <path
        d="M7.1 11.7L9.3 8.1M11.1 8.1L13.1 11.1M7.9 13.1H12.3"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconPlus(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </Svg>
  );
}

export function IconMinus(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M3.5 8h9" />
    </Svg>
  );
}

export function IconClose(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
    </Svg>
  );
}

export function IconRefresh(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M13.2 6.2A5.25 5.25 0 004 4.8L2.6 6.2M2.6 3.5v2.7h2.7M2.8 9.8A5.25 5.25 0 0012 11.2l1.4-1.4M13.4 12.5V9.8h-2.7" />
    </Svg>
  );
}

export function IconSettings(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.1" />
      <path d="M8 2.1v1.2M8 12.7v1.2M2.1 8h1.2M12.7 8h1.2M3.8 3.8l.9.9M11.3 11.3l.9.9M12.2 3.8l-.9.9M4.7 11.3l-.9.9" />
    </Svg>
  );
}

export function IconPlay(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M5 3.6l7.5 4.4L5 12.4V3.6z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconStop(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconCopy(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4" />
      <path d="M3.5 10.5V4a1 1 0 011-1H11" />
    </Svg>
  );
}

export function IconCheck(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M3.5 8.4l3 3 6-6.4" />
    </Svg>
  );
}

export function IconChevronDown(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M4.25 6.25L8 10l3.75-3.75" />
    </Svg>
  );
}

export function IconChevronRight(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M6.25 4.25L10 8l-3.75 3.75" />
    </Svg>
  );
}

export function IconArrowUp(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 12.5V3.5M4.5 7L8 3.5 11.5 7" />
    </Svg>
  );
}

export function IconArrowDown(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 3.5v9M4.5 9L8 12.5 11.5 9" />
    </Svg>
  );
}

export function IconFit(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M2.75 5.5V3.75a1 1 0 011-1H5.5M10.5 2.75h1.75a1 1 0 011 1V5.5M13.25 10.5v1.75a1 1 0 01-1 1H10.5M5.5 13.25H3.75a1 1 0 01-1-1V10.5" />
    </Svg>
  );
}

export function IconSearch(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="7.1" cy="7.1" r="4.1" />
      <path d="M10.2 10.2l3 3" />
    </Svg>
  );
}

export function IconFolder(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M2.25 4.5a1 1 0 011-1h3l1.3 1.4h5.2a1 1 0 011 1v6.1a1 1 0 01-1 1h-9.5a1 1 0 01-1-1V4.5z" />
    </Svg>
  );
}

export function IconGraph(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="4" cy="11.5" r="1.75" />
      <circle cx="8.2" cy="4.2" r="1.75" />
      <circle cx="12.2" cy="11.2" r="1.75" />
      <path d="M5 10l2.2-4.2M9.2 5.7l2.1 3.9M5.8 11.4h4.6" />
    </Svg>
  );
}

export function IconAgents(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3" width="11" height="8" rx="2" />
      <path d="M5.5 13.5h5M8 11v2.5M6 7h.01M10 7h.01" />
    </Svg>
  );
}

export function IconMessage(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M3 3.75h10a1 1 0 011 1v6a1 1 0 01-1 1H6.5L3.5 14v-2.25H3a1 1 0 01-1-1v-6a1 1 0 011-1z" />
    </Svg>
  );
}

export function IconBrain(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M6 3a2.2 2.2 0 00-2.2 2.2c0 .4.1.8.3 1.1A2.2 2.2 0 003 8.2a2.2 2.2 0 001.2 2A2.2 2.2 0 006.3 13H8V3H6zM10 3a2.2 2.2 0 012.2 2.2c0 .4-.1.8-.3 1.1a2.2 2.2 0 011.1 1.9 2.2 2.2 0 01-1.2 2A2.2 2.2 0 019.7 13H8V3h2z" />
    </Svg>
  );
}

export function IconWrench(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M10.4 2.7a3 3 0 00-3.7 3.9L3 10.3a1.2 1.2 0 101.7 1.7l3.7-3.7a3 3 0 003.9-3.7l-1.7 1.7-1.9-1.9 1.7-1.7z" />
    </Svg>
  );
}

export function IconBolt(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8.8 2.2L4.2 8.7h3.6l-.8 5.1 4.8-6.6H8.2l.6-5z" />
    </Svg>
  );
}

export function IconTrash(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M3 4.5h10M6 4.5V3.2h4v1.3M4.5 4.5l.6 8.3h5.8l.6-8.3" />
    </Svg>
  );
}

export function IconUpload(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 10.5V3M5 5.8L8 2.8l3 3M3 11.2v1.6a1 1 0 001 1h8a1 1 0 001-1v-1.6" />
    </Svg>
  );
}

export function IconDownload(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 2.8v7.5M5 7.5l3 3 3-3M3 11.2v1.6a1 1 0 001 1h8a1 1 0 001-1v-1.6" />
    </Svg>
  );
}

export function IconCpu(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" />
      <path d="M6.2 4V2.5M9.8 4V2.5M6.2 13.5V12M9.8 13.5V12M4 6.2H2.5M4 9.8H2.5M13.5 6.2H12M13.5 9.8H12" />
    </Svg>
  );
}

export function IconTarget(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5" />
      <circle cx="8" cy="8" r="2" />
    </Svg>
  );
}

export function IconTimeline(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M4.2 3.2v9.6" />
      <circle cx="4.2" cy="4" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="4.2" cy="8" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="4.2" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <path d="M7.2 4h5.6M7.2 8h4.2M7.2 12h5.6" />
    </Svg>
  );
}

export function IconTasks(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="2.25" y="3" width="11.5" height="10" rx="1.6" />
      <path d="M4.6 6.5l1.9 1.6-1.9 1.6M7.8 9.8h3.3" />
    </Svg>
  );
}

export function IconReport(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M4.2 2.5h5.2l2.4 2.4v8.6a1 1 0 01-1 1H4.2a1 1 0 01-1-1v-10a1 1 0 011-1z" />
      <path d="M9.4 2.5v2.4h2.4M5.4 8h5.2M5.4 10.6h3.8" />
    </Svg>
  );
}

export function IconAnalytics(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M2.5 2.5v11h11" />
      <path d="M4.5 10.2l2.6-3.1 2.4 1.8 3.6-4.7" />
      <circle cx="4.5" cy="10.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="7.1" cy="7.1" r="1" fill="currentColor" stroke="none" />
      <circle cx="9.5" cy="8.9" r="1" fill="currentColor" stroke="none" />
      <circle cx="13.1" cy="4.2" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}
