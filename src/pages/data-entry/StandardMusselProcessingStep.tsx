import SpecimenStandardStep, { type SpecimenStepProps } from "./SpecimenStandardStep";

type Props = Omit<SpecimenStepProps, "processingType">;

export default function StandardMusselProcessingStep(props: Props) {
  return <SpecimenStandardStep {...props} processingType="standard_mussel" />;
}
