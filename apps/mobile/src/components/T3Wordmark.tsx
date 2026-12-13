import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 69 / 76;
  return (
    <Svg
      accessibilityLabel="D3"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="16 12 69 76"
    >
      <ThemedPath
        d="M20 16H47A34 34 0 0 1 47 84H20Z M33 29H47A21 21 0 0 1 47 71H33Z M46 42H48A8 8 0 0 1 48 58H46Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={7}
      />
    </Svg>
  );
}
