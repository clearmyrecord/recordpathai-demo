import unittest
from wood_extract_audit import audit, date

class ExtractTest(unittest.TestCase):
    def setUp(self):
        case = '2000CR0001'
        self.sample = {'row':2,'r':[2000,case,'TEST, PERSON','', '01/02/1980','Example','F4','TEST',1,'Dismissed','05/09/2001','03/01/2000','01/01/2002','','3','crex1.dat','fixture']}
        key = case.ljust(20)
        self.lines = [(1,key+'1'+'20000301'+' '*25+'20020101'),
                      (2,key+'2'+'TEST'.ljust(25)+'PERSON'.ljust(25)+' '*50+'19800102'+'0'*6),
                      (3,key+'3'+'TEST'.ljust(10)+'Example'.ljust(50)+'Dismissed'.ljust(25)+'20010509'+'0'*12+'F4'.ljust(50))]

    def test_date_mapping(self):
        item = audit(self.sample,self.lines)
        fields = {v['field']:v for v in item['events']}
        self.assertIn('date_warning',item)
        self.assertEqual(fields['reported_charge_outcome_date']['observed'],'2001-05-09')
        self.assertEqual(fields['case_filing_date']['status'],'source_only')
        self.assertNotIn('final_discharge_date',fields)

    def test_identity_hold(self):
        self.sample['r'][4]='01/03/1980'
        self.assertEqual(audit(self.sample,self.lines)['events'],[])

    def test_bad_layout(self):
        self.assertIn('hold',audit(self.sample,self.lines[:-1]))

    def test_invalid_date(self):
        with self.assertRaises(ValueError):
            date('20000231')
