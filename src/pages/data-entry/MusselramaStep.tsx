import SpecimenStandardStep, { type SpecimenStepProps } from "./SpecimenStandardStep";

type Props = Omit<SpecimenStepProps, "processingType">;

export default function MusselramaStep(props: Props) {
  return <SpecimenStandardStep {...props} processingType="musselrama" />;
}
