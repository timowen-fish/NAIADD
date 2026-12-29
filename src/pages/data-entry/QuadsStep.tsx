import SpecimenStandardStep, { type SpecimenStepProps } from "./SpecimenStandardStep";

type Props = Omit<SpecimenStepProps, "processingType">;

export default function QuadsStep(props: Props) {
  return <SpecimenStandardStep {...props} processingType="quads" />;
}
